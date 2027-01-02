import { existsSync } from 'node:fs';

import { commitMessageSetting } from '../engine/acp/catalog';
import { runProgram } from '../process/run';
import { failedRead, failedReadMessage, modelsOf, openedSession } from './acp-options';
import { antigravityImages, antigravityNativeImages } from './antigravity-image';
import {
    ANTIGRAVITY_ACP_ARGS,
    AUTHENTICATION_REQUIRED,
    antigravityCommitMessage,
    antigravityPullRequest,
} from './antigravity-text';
import { RpcError } from './appserver';

import type { AgentModels, AgentUsage, AgentUsageWindow, MessageDescriptor } from '@clowdy/protocol';
import type { ProbeContext, Provider, ProviderRead } from './types';

const SIGN_IN_PROMPT = /please sign in\b|\bnot signed in\b/i;
const NOT_SIGNED_IN = /\bnot signed in\b/i;
const NETWORK_OR_VERIFY_ERROR =
    /\b(?:could not (?:reach|verify|connect)|failed to verify|unable to verify|connection refused|connection reset|proxyconnect|timed out|i\/o timeout|context deadline exceeded|no such host|temporary failure in name resolution|server misbehaving|no route to host|network is down|network is unreachable|dial tcp|tls|eof)\b|(?:Post|Get|Head|Put|Delete|Patch)\s+"https?:\/\//i;
const UNSUPPORTED_SUBCOMMAND = /unexpected argument|unknown command/i;
const USAGE_HELP = /^Usage(?:\s+of\b|:)/im;

const SESSION_MINUTES = 5 * 60;
const WEEK_MINUTES = 7 * 24 * 60;
const UNKNOWN_FLAG = /unknown flag|flags? provided but not defined/i;

type AntigravityWindowKind = '5h' | 'weekly' | 'other';

interface RawAntigravityRow {
    group: string;
    name: string;
    windowKind: AntigravityWindowKind;
    usedPercent: number;
    resetsAt: number;
}

const slug = (name: string): string =>
    name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');

const clampPercent = (value: number): number => Math.min(100, Math.max(0, Math.round(value)));

function classifyWindow(window: unknown, name: string): AntigravityWindowKind {
    if (window === '5h' || /^(?:five|5)\s*hour$/i.test(name)) return '5h';
    if (window === 'weekly' || /^weekly$/i.test(name)) return 'weekly';

    return 'other';
}

function buildAntigravityWindows(rows: RawAntigravityRow[]): AgentUsageWindow[] {
    let primary: string | undefined;
    const groupOrder = new Map<string, number>();
    const ranked: { groupIndex: number; windowRank: number; window: AgentUsageWindow }[] = [];

    for (const row of rows) {
        primary ??= row.group;

        let groupIndex = groupOrder.get(row.group);

        if (groupIndex === undefined) {
            groupIndex = groupOrder.size;
            groupOrder.set(row.group, groupIndex);
        }

        const scoped = row.group !== primary;
        const scope = row.group.replace(/\s*models$/i, '').trim() || row.group;
        const resets = Number.isFinite(row.resetsAt) ? { resetsAt: row.resetsAt } : {};
        const modelFamilies = /^Gemini$/i.test(scope)
            ? ['gemini']
            : /^Claude and GPT$/i.test(scope)
              ? ['claude', 'gpt']
              : undefined;

        if (row.windowKind === '5h') {
            ranked.push({
                groupIndex,
                windowRank: 0,
                window: {
                    id: scoped ? `session:${slug(row.group)}` : 'session',
                    label: scoped ? `Session (${scope})` : 'Session',
                    kind: scoped ? 'scoped' : 'quota',
                    ...(modelFamilies && { modelFamilies }),
                    usedPercent: row.usedPercent,
                    durationMinutes: SESSION_MINUTES,
                    ...resets,
                },
            });
        } else if (row.windowKind === 'weekly') {
            ranked.push({
                groupIndex,
                windowRank: 1,
                window: {
                    id: scoped ? `weekly:${slug(row.group)}` : 'weekly',
                    label: scoped ? scope : 'Week',
                    kind: scoped ? 'scoped' : 'quota',
                    ...(modelFamilies && { modelFamilies }),
                    usedPercent: row.usedPercent,
                    durationMinutes: WEEK_MINUTES,
                    ...resets,
                },
            });
        } else {
            ranked.push({
                groupIndex,
                windowRank: 2,
                window: {
                    id: `${slug(row.name)}${scoped ? `:${slug(row.group)}` : ''}`,
                    label: scoped ? `${row.name} (${scope})` : row.name,
                    kind: scoped ? 'scoped' : 'quota',
                    ...(modelFamilies && { modelFamilies }),
                    usedPercent: row.usedPercent,
                    ...resets,
                },
            });
        }
    }

    // Primary group first, then scoped groups; within each group, shortest limit (5h / Session) before Week.
    ranked.sort((a, b) => a.groupIndex - b.groupIndex || a.windowRank - b.windowRank);

    return ranked.map(entry => entry.window);
}

function parseAntigravityTsv(output: string): RawAntigravityRow[] {
    const rows: RawAntigravityRow[] = [];

    for (const line of output.split('\n')) {
        const [group, limit, left, resets] = line.split('\t').map(cell => cell.trim());
        const remaining = /^(\d{1,3}(?:\.\d+)?)%$/.exec(left ?? '')?.[1];
        const name = limit?.replace(/\s*limit remaining$/i, '');

        if (!group || !name || remaining === undefined) {
            continue;
        }

        rows.push({
            group,
            name,
            windowKind: classifyWindow(undefined, name),
            usedPercent: clampPercent(100 - Number(remaining)),
            resetsAt: Date.parse(resets ?? ''),
        });
    }

    return rows;
}

function parseAntigravityJson(output: string): RawAntigravityRow[] | undefined {
    let parsed: unknown;

    try {
        parsed = JSON.parse(output);
    } catch {
        return undefined;
    }

    if (!parsed || typeof parsed !== 'object') return undefined;

    const command = (parsed as { command?: { data?: { groups?: unknown } }; response?: unknown }).command;
    const groups = command?.data?.groups;

    if (!Array.isArray(groups)) {
        const response = (parsed as { response?: unknown }).response;

        return typeof response === 'string' ? parseAntigravityTsv(response) : undefined;
    }

    const rows: RawAntigravityRow[] = [];

    for (const entry of groups) {
        if (!entry || typeof entry !== 'object') continue;

        const group =
            typeof (entry as { name?: unknown }).name === 'string' ? (entry as { name: string }).name.trim() : '';
        const buckets = (entry as { buckets?: unknown }).buckets;

        if (!group || !Array.isArray(buckets)) continue;

        for (const bucket of buckets) {
            if (!bucket || typeof bucket !== 'object') continue;

            const {
                name: rawName,
                window,
                remaining_fraction: fraction,
                reset_time: resetTime,
            } = bucket as {
                name?: unknown;
                window?: unknown;
                remaining_fraction?: unknown;
                reset_time?: unknown;
            };
            const name = typeof rawName === 'string' ? rawName.trim().replace(/\s*limit remaining$/i, '') : '';

            if (!name || typeof fraction !== 'number' || !Number.isFinite(fraction)) continue;

            rows.push({
                group,
                name,
                windowKind: classifyWindow(window, name),
                usedPercent: clampPercent((1 - fraction) * 100),
                resetsAt: typeof resetTime === 'string' ? Date.parse(resetTime) : Number.NaN,
            });
        }
    }

    return rows;
}

/**
 * Quota windows from `agy usage --json` (or the tab-separated fallback): `agy` prints `Weekly` before `Five Hour`, so this puts the shortest window first (`Session`,
 * then `Week`, matching Claude and Codex) and distinguishes scoped groups by window (`Session (Claude and GPT)` and `Claude and GPT`).
 */
export function readAntigravityUsage(output: string): AgentUsageWindow[] {
    const trimmed = output.trimStart();
    const jsonRows = trimmed.startsWith('{') ? parseAntigravityJson(trimmed) : undefined;

    return buildAntigravityWindows(jsonRows ?? parseAntigravityTsv(output));
}

/**
 * Cross-checks `agy login --status` when `agy usage` fails, so a transient network or token-refresh failure is not mistaken
 * for a sign-out. Older `agy` versions or test stubs that lack `--status` fall back to `usageOutput`.
 */
async function checkAntigravitySignIn(
    context: ProbeContext,
    usageOutput: string
): Promise<'signed-in' | 'signed-out' | 'unknown'> {
    const statusRun = await runProgram(context.program, ['login', '--status'], {
        env: context.env,
        cwd: context.cwd,
        timeoutMs: 15_000,
        signal: context.signal,
    });

    if (statusRun.error || statusRun.timedOut) return 'unknown';
    if (statusRun.code === 0) return 'signed-in';

    const statusOutput = `${statusRun.stdout}\n${statusRun.stderr}`;
    const statusSupported =
        statusOutput.trim().length > 0 &&
        !UNKNOWN_FLAG.test(statusOutput) &&
        !UNSUPPORTED_SUBCOMMAND.test(statusOutput) &&
        !USAGE_HELP.test(statusOutput);

    if (statusSupported) {
        return NOT_SIGNED_IN.test(statusOutput) && !NETWORK_OR_VERIFY_ERROR.test(statusOutput)
            ? 'signed-out'
            : 'unknown';
    }

    return SIGN_IN_PROMPT.test(usageOutput) && !NETWORK_OR_VERIFY_ERROR.test(usageOutput) ? 'signed-out' : 'unknown';
}

/**
 * Whether somebody is signed in to Antigravity, and what is left of the quota, from `agy usage --json` (falling back to `agy usage` if an older CLI rejects `--json`).
 * Signed out it printed `Error: Please sign in to view ...` and exited 1; signed in it returned the quota groups and exited 0.
 * When `usage` fails, `agy login --status` confirms whether credentials are actually absent (`not signed in`) or only unreachable (`could not verify saved credentials`).
 */
async function readAntigravity(context: ProbeContext): Promise<ProviderRead> {
    const unavailable = (detail: string, _details?: unknown, detailMessage?: MessageDescriptor): AgentUsage => ({
        state: 'unavailable',
        windows: [],
        detail,
        detailMessage,
    });
    const readError = (detail: string, detailMessage?: MessageDescriptor): AgentUsage => ({
        state: 'error',
        windows: [],
        detail,
        ...(detailMessage && { detailMessage }),
    });
    let run = await runProgram(context.program, ['usage', '--json'], {
        env: context.env,
        cwd: context.cwd,
        timeoutMs: 30_000,
        signal: context.signal,
    });

    if (!run.error && !run.timedOut && run.code !== 0 && UNKNOWN_FLAG.test(`${run.stdout}\n${run.stderr}`)) {
        run = await runProgram(context.program, ['usage'], {
            env: context.env,
            cwd: context.cwd,
            timeoutMs: 30_000,
            signal: context.signal,
        });
    }

    if (run.error || run.timedOut) {
        const detail = run.timedOut ? 'Antigravity did not answer in time' : 'Could not start Antigravity';

        return { signIn: { status: 'unknown', detail }, usage: readError(detail) };
    }

    if (run.code === 0) {
        const windows = readAntigravityUsage(run.stdout);

        return {
            signIn: { status: 'signed-in' },
            usage:
                windows.length > 0
                    ? { state: 'ok', windows, fetchedAt: context.now() }
                    : unavailable('Antigravity did not report its quota', undefined, { key: 'daemon_2194189f5443' }),
        };
    }

    const signInStatus = await checkAntigravitySignIn(context, `${run.stdout}\n${run.stderr}`);

    if (signInStatus === 'signed-out') {
        return {
            signIn: { status: 'signed-out' },
            usage: unavailable('Sign in to see the quota', undefined, { key: 'daemon_79d63fd4d0b1' }),
        };
    }

    const quotaDetail = 'Antigravity could not read its quota';
    const quotaDetailMessage: MessageDescriptor = { key: 'daemon_0416bc73b707' };

    return {
        signIn:
            signInStatus === 'signed-in'
                ? { status: 'signed-in' }
                : { status: 'unknown', detail: quotaDetail, detailMessage: quotaDetailMessage },
        usage: readError(quotaDetail, quotaDetailMessage),
    };
}

/**
 * The model of a session `agy acp` opens with no prompt, with the thinking levels it takes. Such a session is saved as an untitled conversation of 416 KB that `agy conversations list` shows
 * (`session/list` does not, and `session/close` keeps it) and an empty folder in `~/.gemini/antigravity-cli/brain`, so the read deletes the conversation it made, by its id, with the CLI's own
 * `agy conversations clean --yes <id>` (run on one made by a read: it deleted that one and no other). The empty folder stays, and the list is read when somebody asks for it and kept for ten minutes.
 */
async function antigravityModels(context: ProbeContext): Promise<AgentModels> {
    try {
        const { sessionId, options, capabilities } = await openedSession(
            context,
            context.args ?? ANTIGRAVITY_ACP_ARGS,
            30_000
        );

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
            ? { state: 'ok', models, fetchedAt: context.now(), ...(capabilities && { capabilities }) }
            : {
                  state: 'error',
                  models: [],
                  detail: 'Antigravity listed no models',
                  detailMessage: { key: 'daemon_9898de52ccca' },
              };
    } catch (error) {
        return {
            state: 'error',
            models: [],
            detail:
                error instanceof RpcError && error.code === AUTHENTICATION_REQUIRED
                    ? 'Antigravity is not signed in: run agy acp --login in a terminal'
                    : failedRead(error, 'Antigravity'),
            detailMessage:
                error instanceof RpcError && error.code === AUTHENTICATION_REQUIRED
                    ? { key: 'daemon_antigravity_signin' }
                    : failedReadMessage(error, 'Antigravity'),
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
 * Antigravity keeps its own conversations and account, independently of Gemini CLI. Measured on 1.5.22 (macOS arm64, 2026-12-02; https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/provider-trial/antigravity.md), signed in on a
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
    windowsInstaller: { url: 'https://antigravity.google/cli/install.ps1' },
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
    gitTextPriority: 8,
    commitMessage: { kind: 'custom', run: antigravityCommitMessage },
    pullRequest: { kind: 'comparison', outputLimitIsTooLarge: true, run: antigravityPullRequest },
    images: antigravityImages,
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
        launch: { kind: 'binary', args: ANTIGRAVITY_ACP_ARGS },
        ownImages: true,
        nativeImages: antigravityNativeImages,
        // In a terminal: it prints the Google link, then asks for the code the page shows.
        login: 'agy acp --login',
        // `initialize` says `_meta.antigravity.systemPrompt.append`, and a string there is the system prompt: a session opened with it answered a question about it, and one titled itself from the
        // first message ("Secret Word Reveal"), where the prompt put in front of the first message made every title "Clowdy Desktop App Orchestrator Setup". It does not keep it
        // across processes: `session/resume` without the `_meta` answered "none was provided", with it the word. So the engine sends it on every session request.
        systemPromptMeta: text => ({ antigravity: { systemPrompt: { append: text } } }),
        // `/compact` is an advertised command that Antigravity runs itself: a session at 17,995 tokens answered "Context compacted" and reported 14,418.
        compact: '/compact',
        // Verified against `agy` 1.5.29: `agent_message_chunk` attaches step-keyed `messageId` values (`step-N`), and `session/fork` honors `_meta.jetbrains.air.fork` (`{ version: 1, messageId }`) on ACP v1.
        fork: true,
        // Verified against `agy` 1.5.29: sending a second `session/prompt` mid-turn settles the prior `session/prompt` (`end_turn`), keeps active tool calls running, and finishes under the latest prompt.
        promptSteer: true,
        settings: [
            {
                id: 'disableTelemetry',
                label: 'Disable telemetry',
                labelMessage: { key: 'daemon_antigravity_disable_telemetry' },
                description: 'Stop sending Antigravity telemetry from new sessions started by Clowdy',
                descriptionMessage: { key: 'daemon_antigravity_disable_telemetry_desc' },
                default: false,
                effect: on => (on ? { args: ['--disable-telemetry'] } : {}),
            },
            commitMessageSetting('Antigravity'),
        ],
        // A token count up to the model's window (the CLI's changelog, 1.5.15; `agy acp` reads it per session since a later 1.5 release).
        contextLimit: {
            default: 'auto',
            effect: tokens => ({ env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: String(tokens) } }),
        },
        // `session_info_update` carries a title Antigravity gives a session after the first message, and it reads the system prompt too: with Clowdy's in front of the first message the
        // titles were "Clowdy Desktop App Orchestrator Setup", with it as the system prompt "Clowdy Orchestrate Shell Date" for a prompt that ran `date` (a bare prompt got "Run Date Command In
        // Shell"). Its title is model-written, right after the first message, so the chat takes it unless it names Clowdy and the person's message does not (`namesClowdy`).
    },
    // The modes of `session/new`, each seen with a real command or edit: `default` asked for a command, `accept-edits` edited a file with no request and asked for `date`, `auto` ran
    // `date`, `uname -s` and `rm fruit.txt` with no request (the CLI's own text says it asks before irreversible actions; a plain `rm` of one file was not one). `plan` is left out.
    permissions: {
        presets: [
            {
                id: 'ask',
                description:
                    'Asks before running commands and editing files; Antigravity rules may allow some without asking',
                descriptionMessage: { key: 'daemon_756eaf7087c2' },
            },
            {
                id: 'accept-edits',
                description: 'Edits files in the workspace on its own and asks before running commands',
                descriptionMessage: { key: 'daemon_d1ad1b98d980' },
            },
            {
                id: 'auto',
                description: 'Antigravity approves edits and commands it judges safe, and asks about irreversible ones',
                descriptionMessage: { key: 'daemon_471b6e1c2fdf' },
            },
            {
                id: 'full',
                description: 'Clowdy allows everything the agent asks permission for',
                descriptionMessage: { key: 'daemon_abef6f6de195' },
            },
        ],
        apply: preset => ({
            ...(preset !== 'full' && { mode: preset === 'ask' ? 'default' : preset, strictMode: true }),
            answer: preset === 'full' ? 'allow' : 'ask',
        }),
    },
};
