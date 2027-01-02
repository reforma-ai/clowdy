import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hasModelQuota, providerQuotaWeight } from '@clowdy/protocol';

import { antigravity, readAntigravityUsage } from '../src/providers/antigravity';
import { antigravityCommitMessage, antigravityPullRequest } from '../src/providers/antigravity-text';
import { PROVIDERS } from '../src/providers/builtin';
import { PullRequestDescriptionError } from '../src/providers/descriptionError';
import { COMPARISON_PROMPT_LIMIT } from '../src/providers/pullRequestRecipe';
import { GenerateFailure } from '../src/providers/recipe';
import { ProvidersService } from '../src/providers/service';
import { updateCommand } from '../src/providers/updater';
import { FAKE_AGENT } from './acp-helpers';
import { cleanTempDirs, tempDir, waitFor } from './helpers';

import type { AgentInfo } from '@clowdy/protocol';
import type { AgentRegistry } from '../src/engine/acp/registry';
import type { ProbeContext } from '../src/providers/types';

afterAll(cleanTempDirs);

/** An `agy` that is the script `body`, called as the provider calls it. */
function agy(body: string, env: Record<string, string> = {}): ProbeContext {
    const dir = tempDir('clowdy-agy');
    const program = join(dir, 'agy');

    writeFileSync(program, `#!/bin/sh\n${body}\n`);
    chmodSync(program, 0o755);

    return {
        program,
        env: { PATH: process.env.PATH ?? '', ...env },
        cwd: dir,
        home: dir,
        platform: process.platform,
        fetch,
        now: () => 42,
    };
}

/** What `agy usage` printed on 2026-12-02 on a signed-in Starter Quota account (tabs between the cells). */
const USAGE = 'Gemini Models\tWeekly Limit Remaining\t91%\t2026-12-10T00:45:50Z\n';

describe('Antigravity provider', () => {
    test('declares what was seen of agy and a sign-in that takes the code pasted back', () => {
        expect(PROVIDERS).toContain(antigravity);
        expect(antigravity.spec).toMatchObject({
            programs: ['agy'],
            launch: { kind: 'binary', args: ['acp', '--process-per-session'] },
            login: 'agy acp --login',
            compact: '/compact',
            fork: true,
            promptSteer: true,
        });
        // Its title is model-written, right after the first message: it goes to the chat's checks, and it has no switch for it.
        expect(antigravity.spec.settings?.map(setting => setting.id) ?? []).not.toContain('chatTitle');
        // `agy acp --login` waits for the authorization code on its standard input: the card has a box for it.
        expect(antigravity.login).toMatchObject({ args: ['acp', '--login'], pasteCode: { hint: expect.any(String) } });
        expect(updateCommand(antigravity)).toBe('agy update');
        expect(antigravity.models).toBeDefined();
    });

    test('maps each preset to the mode it was seen to have, and asks for every one but full', () => {
        const permissions = antigravity.permissions!;

        expect(permissions.presets.map(preset => preset.id)).toEqual(['ask', 'accept-edits', 'auto', 'full']);
        expect(permissions.apply('ask')).toEqual({ mode: 'default', strictMode: true, answer: 'ask' });
        expect(permissions.apply('accept-edits')).toEqual({ mode: 'accept-edits', strictMode: true, answer: 'ask' });
        expect(permissions.apply('auto')).toEqual({ mode: 'auto', strictMode: true, answer: 'ask' });
        expect(permissions.apply('full')).toEqual({ answer: 'allow' });
    });

    test('reads the quota rows of agy usage as unified windows, shortest first', () => {
        expect(readAntigravityUsage(USAGE)).toEqual([
            {
                id: 'weekly',
                label: 'Week',
                kind: 'quota',
                modelFamilies: ['gemini'],
                durationMinutes: 10080,
                usedPercent: 9,
                resetsAt: Date.parse('2026-12-10T00:45:50Z'),
            },
        ]);
        expect(
            readAntigravityUsage(
                [
                    'Gemini Models\tWeekly Limit Remaining\t91%\t2026-12-10T00:45:50Z',
                    'Gemini Models\tFive Hour Limit Remaining\t98%\t2026-12-03T03:00:00Z',
                    'Claude and GPT models\tWeekly Limit Remaining\t100%\t',
                    'Claude and GPT models\tFive Hour Limit Remaining\t40.5%\t2026-12-03T03:00:00Z',
                    'Fetching usage...',
                    'not\ta\trow',
                ].join('\n')
            )
        ).toEqual([
            {
                id: 'session',
                label: 'Session',
                kind: 'quota',
                modelFamilies: ['gemini'],
                durationMinutes: 300,
                usedPercent: 2,
                resetsAt: Date.parse('2026-12-03T03:00:00Z'),
            },
            {
                id: 'weekly',
                label: 'Week',
                kind: 'quota',
                modelFamilies: ['gemini'],
                durationMinutes: 10080,
                usedPercent: 9,
                resetsAt: Date.parse('2026-12-10T00:45:50Z'),
            },
            {
                id: 'session:claude-and-gpt-models',
                label: 'Session (Claude and GPT)',
                kind: 'scoped',
                modelFamilies: ['claude', 'gpt'],
                durationMinutes: 300,
                usedPercent: 60,
                resetsAt: Date.parse('2026-12-03T03:00:00Z'),
            },
            {
                id: 'weekly:claude-and-gpt-models',
                label: 'Claude and GPT',
                kind: 'scoped',
                modelFamilies: ['claude', 'gpt'],
                durationMinutes: 10080,
                usedPercent: 0,
            },
        ]);
        expect(readAntigravityUsage('Fetching usage...\n')).toEqual([]);
        // A reset that does not parse is left out, and a remainder past 100% does not make a negative use.
        expect(readAntigravityUsage('Gemini Models\tWeekly Limit Remaining\t120%\tsoon\n')).toEqual([
            {
                id: 'weekly',
                label: 'Week',
                kind: 'quota',
                modelFamilies: ['gemini'],
                durationMinutes: 10080,
                usedPercent: 0,
            },
        ]);
    });

    test('prefers agy usage --json for exact remaining fractions and structured windows, falling back if --json is rejected', async () => {
        const jsonOutput = JSON.stringify({
            command: {
                name: 'usage',
                data: {
                    groups: [
                        {
                            name: 'Gemini Models',
                            buckets: [
                                {
                                    name: 'Weekly Limit Remaining',
                                    window: 'weekly',
                                    remaining_fraction: 0.9929,
                                    reset_time: '2026-12-18T20:05:48Z',
                                },
                                {
                                    name: 'Five Hour Limit Remaining',
                                    window: '5h',
                                    remaining_fraction: 0.9842,
                                    reset_time: '2026-12-12T01:05:48Z',
                                },
                            ],
                        },
                        {
                            name: 'Claude and GPT models',
                            buckets: [
                                { name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1 },
                                { name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.8 },
                            ],
                        },
                    ],
                },
            },
        });

        expect(readAntigravityUsage(jsonOutput)).toEqual([
            {
                id: 'session',
                label: 'Session',
                kind: 'quota',
                modelFamilies: ['gemini'],
                durationMinutes: 300,
                usedPercent: 2,
                resetsAt: Date.parse('2026-12-12T01:05:48Z'),
            },
            {
                id: 'weekly',
                label: 'Week',
                kind: 'quota',
                modelFamilies: ['gemini'],
                durationMinutes: 10080,
                usedPercent: 1,
                resetsAt: Date.parse('2026-12-18T20:05:48Z'),
            },
            {
                id: 'session:claude-and-gpt-models',
                label: 'Session (Claude and GPT)',
                kind: 'scoped',
                modelFamilies: ['claude', 'gpt'],
                durationMinutes: 300,
                usedPercent: 20,
            },
            {
                id: 'weekly:claude-and-gpt-models',
                label: 'Claude and GPT',
                kind: 'scoped',
                modelFamilies: ['claude', 'gpt'],
                durationMinutes: 10080,
                usedPercent: 0,
            },
        ]);

        const legacyCli = agy(
            `if [ "$2" = "--json" ]; then echo "Error: unknown flag: --json" >&2; exit 1; fi\nprintf '%s' '${USAGE.replace(/\n$/, '')}'`
        );

        expect(await antigravity.read!(legacyCli)).toMatchObject({
            signIn: { status: 'signed-in' },
            usage: { state: 'ok', windows: [{ id: 'weekly', usedPercent: 9 }] },
        });
    });

    test.each([false, true])('scores Antigravity models against their own quota pool (legacy: %s)', legacy => {
        const score = (geminiRemaining: number, otherRemaining: number) => {
            const gemini = `Gemini Models\tWeekly Limit Remaining\t${geminiRemaining}%\t\n`;
            const other = `Claude and GPT models\tWeekly Limit Remaining\t${otherRemaining}%\t\n`;
            return [gemini + other, other + gemini].map(reading => {
                const parsed = readAntigravityUsage(reading);
                const windows = legacy ? parsed.map(({ modelFamilies: _, ...window }) => window) : parsed;
                const agent = { id: 'antigravity', usage: { state: 'ok' as const, windows } };
                return ['gemini-neon', 'claude-sonnet', 'gpt-sol'].map(model => providerQuotaWeight(agent, model));
            });
        };

        expect([score(100, 0), score(0, 100)]).toEqual([
            [
                [1, 0, 0],
                [1, 0, 0],
            ],
            [
                [0, 1, 1],
                [0, 1, 1],
            ],
        ]);
    });

    test('recognizes a live legacy model quota when the other pool has reset', () => {
        const agent: Pick<AgentInfo, 'id' | 'usage'> = {
            id: 'antigravity',
            usage: {
                state: 'ok',
                windows: [
                    { id: 'weekly', label: 'Week', usedPercent: 0 },
                    {
                        id: 'session:claude-and-gpt-models',
                        label: 'Session (Claude and GPT)',
                        usedPercent: 100,
                        resetsAt: 1,
                    },
                ],
            },
        };

        expect({
            needsModel: hasModelQuota(agent, 2),
            gemini: providerQuotaWeight(agent, 'gemini-neon', 80, 100, 2),
            gpt: providerQuotaWeight(agent, 'gpt-sol', 80, 100, 2),
        }).toEqual({ needsModel: true, gemini: 1, gpt: undefined });
    });

    test('says signed in with the quota when agy usage lists it, and signed out for the message it printed', async () => {
        const signedOut = agy(
            '[ "$1" = usage ] || exit 2\necho "Fetching usage..."\necho "Error: Please sign in to view usage. Launch the CLI without arguments to sign in." >&2\nexit 1'
        );
        const signedIn = agy(`[ "$1" = usage ] || exit 2\nprintf '%s' '${USAGE.replace(/\n$/, '')}'`);

        expect(await antigravity.read!(signedOut)).toMatchObject({
            signIn: { status: 'signed-out' },
            usage: { state: 'unavailable' },
        });
        expect(await antigravity.read!(signedIn)).toMatchObject({
            signIn: { status: 'signed-in' },
            usage: { state: 'ok', fetchedAt: 42, windows: [{ id: 'weekly', usedPercent: 9 }] },
        });
        // Exit 0 with nothing to read is signed in, with no quota to show.
        expect(await antigravity.read!(agy('echo "Fetching usage..."'))).toMatchObject({
            signIn: { status: 'signed-in' },
            usage: { state: 'unavailable', windows: [] },
        });
    });

    test('does not call a failure that is not about signing in a sign-out', async () => {
        expect(await antigravity.read!(agy('echo "Error: could not reach the server" >&2\nexit 1'))).toMatchObject({
            signIn: { status: 'unknown', detail: expect.any(String) },
            usage: { state: 'error' },
        });
        expect(await antigravity.read!({ ...agy('exit 0'), program: '/nonexistent/agy' })).toMatchObject({
            signIn: { status: 'unknown' },
            usage: { state: 'error' },
        });
    });

    test('uses agy login --status to distinguish real sign-out from network or credential-verification failures', async () => {
        const genuinelySignedOut = agy(
            [
                'case "$1" in',
                'usage) echo "Error: Please sign in to view account usage." >&2; exit 1 ;;',
                'login) echo "Error: not signed in; run \'agy login\' to sign in" >&2; exit 1 ;;',
                '*) exit 2 ;;',
                'esac',
            ].join('\n')
        );
        expect(await antigravity.read!(genuinelySignedOut)).toMatchObject({
            signIn: { status: 'signed-out' },
            usage: { state: 'unavailable' },
        });

        // When Wi-Fi drops while signed in, usage may fail (or fall back to a sign-in message) while login --status cannot reach oauth2.
        const offlineWithCredentials = agy(
            [
                'case "$1" in',
                'usage) echo "Error: Please sign in to view account usage." >&2; exit 1 ;;',
                'login) echo "Error: could not verify saved credentials: Post \\"https://oauth2.googleapis.com/token\\": dial tcp: lookup oauth2.googleapis.com: no such host" >&2; exit 1 ;;',
                '*) exit 2 ;;',
                'esac',
            ].join('\n')
        );
        expect(await antigravity.read!(offlineWithCredentials)).toMatchObject({
            signIn: { status: 'unknown', detail: 'Antigravity could not read its quota' },
            usage: { state: 'error', windows: [] },
        });

        // When usage fails transiently right as the network recovers, login --status keeps the session signed in.
        const usageFailedStillSignedIn = agy(
            [
                'case "$1" in',
                'usage) echo "Error: retrieving quota summary: connection reset" >&2; exit 1 ;;',
                'login) echo "Signed in as user@example.com (Google OAuth)." ; exit 0 ;;',
                '*) exit 2 ;;',
                'esac',
            ].join('\n')
        );
        expect(await antigravity.read!(usageFailedStillSignedIn)).toMatchObject({
            signIn: { status: 'signed-in' },
            usage: { state: 'error', windows: [] },
        });

        // Older CLIs without `login --status` still refuse to call a network failure a sign-out even if the text mentions sign in.
        const legacyOffline = agy(
            [
                'case "$1" in',
                'usage) echo "Error: failed to sign in: Post \\"https://oauth2.googleapis.com/token\\": connection refused" >&2; exit 1 ;;',
                'login) echo "Error: unknown flag: --status" >&2; exit 2 ;;',
                '*) exit 2 ;;',
                'esac',
            ].join('\n')
        );
        expect(await antigravity.read!(legacyOffline)).toMatchObject({
            signIn: { status: 'unknown' },
            usage: { state: 'error' },
        });

        // Plural `flags provided but not defined` triggers the `agy usage` fallback and older-CLI sign-out check.
        const pluralFlagsSignedOut = agy(
            [
                'case "$1" in',
                'usage) if [ "$2" = "--json" ]; then echo "Error: flags provided but not defined: -json" >&2; exit 2; fi; echo "Error: Please sign in to view account usage. Visit https://antigravity.google" >&2; exit 1 ;;',
                'login) echo "Error: flags provided but not defined: -status" >&2; exit 2 ;;',
                '*) exit 2 ;;',
                'esac',
            ].join('\n')
        );
        expect(await antigravity.read!(pluralFlagsSignedOut)).toMatchObject({
            signIn: { status: 'signed-out' },
            usage: { state: 'unavailable' },
        });

        // Older CLIs without a `login` subcommand print `unexpected argument "login"` and fall back to `usage` output.
        const noLoginSubcommand = agy(
            [
                'case "$1" in',
                'usage) echo "Error: Please sign in to view usage." >&2; exit 1 ;;',
                'login) echo "Error: unexpected argument \\"login\\"." >&2; exit 2 ;;',
                '*) exit 2 ;;',
                'esac',
            ].join('\n')
        );
        expect(await antigravity.read!(noLoginSubcommand)).toMatchObject({
            signIn: { status: 'signed-out' },
            usage: { state: 'unavailable' },
        });

        // Aborted `login --status` or `not signed in` mixed with a network error stays `unknown`.
        const aborted = new AbortController();
        const abortedAfterUsage = agy(
            [
                'case "$1" in',
                'usage) echo "Error: Please sign in to view usage." >&2; exit 1 ;;',
                'login) sleep 5 ;;',
                '*) exit 2 ;;',
                'esac',
            ].join('\n')
        );
        setTimeout(() => aborted.abort(), 150);
        expect(await antigravity.read!({ ...abortedAfterUsage, signal: aborted.signal })).toMatchObject({
            signIn: { status: 'unknown' },
            usage: { state: 'error' },
        });

        const mixedVerifyAndNotSignedIn = agy(
            [
                'case "$1" in',
                'usage) echo "Error: Please sign in to view usage." >&2; exit 1 ;;',
                'login) echo "Error: not signed in: could not verify saved credentials" >&2; exit 1 ;;',
                '*) exit 2 ;;',
                'esac',
            ].join('\n')
        );
        expect(await antigravity.read!(mixedVerifyAndNotSignedIn)).toMatchObject({
            signIn: { status: 'unknown' },
            usage: { state: 'error' },
        });
    });

    test('ProvidersService preserves Antigravity quota across an offline blip and recovers via failedOnly refresh', async () => {
        const dir = tempDir('clowdy-agy-service');
        const stateFile = join(dir, 'state.txt');
        writeFileSync(stateFile, 'online');
        const bin = agy(
            [
                `STATE=$(cat "${stateFile}")`,
                'case "$1:$STATE" in',
                `usage:online) printf '%s' '${USAGE.replace(/\n$/, '')}' ;;`,
                'usage:offline) echo "Error: Please sign in to view account usage." >&2; exit 1 ;;',
                'login:offline) echo "Error: could not verify saved credentials: Post \\"https://oauth2.googleapis.com/token\\": connection reset" >&2; exit 1 ;;',
                '*) exit 2 ;;',
                'esac',
            ].join('\n')
        );
        const info: AgentInfo = {
            id: 'antigravity',
            name: 'Antigravity',
            custom: false,
            enabled: true,
            status: 'ready',
            launch: bin.program,
        };
        let now = 1_000_000;
        const service = new ProvidersService({
            registry: {
                probeTarget: async (id: string) =>
                    id === 'antigravity' ? { program: bin.program, env: bin.env } : undefined,
                list: async () => [info],
                nameOf: () => 'Antigravity',
            } as unknown as AgentRegistry,
            providers: [antigravity],
            announce: () => undefined,
            now: () => now,
            cwd: dir,
        });

        try {
            await service.readNow('antigravity');
            expect(service.decorate([info])[0]).toMatchObject({
                signIn: { status: 'signed-in' },
                usage: { state: 'ok', windows: [{ id: 'weekly', usedPercent: 9 }] },
            });

            writeFileSync(stateFile, 'offline');
            now += 10 * 60_000 + 1;
            await service.readNow('antigravity');
            expect(service.decorate([info])[0]).toMatchObject({
                signIn: { status: 'unknown' },
                usage: { state: 'error', windows: [{ id: 'weekly', usedPercent: 9 }] },
            });

            writeFileSync(stateFile, 'online');
            // Even before the 30 s retry backoff elapses, a failedOnly refresh recovers to signed-in + ok.
            now += 1_000;
            service.refresh({ failedOnly: true });
            const recovered = await waitFor(() => {
                const current = service.decorate([info])[0];
                return current?.signIn?.status === 'signed-in' && current.usage?.state === 'ok' ? current : undefined;
            }, 'Antigravity failedOnly recovery');
            expect(recovered).toMatchObject({
                signIn: { status: 'signed-in' },
                usage: { state: 'ok', windows: [{ id: 'weekly', usedPercent: 9 }] },
            });
        } finally {
            service.stop();
        }
    });

    test('lists the model of a session it opens, with its thinking levels, and deletes the conversation that session made', async () => {
        const dir = tempDir('clowdy-agy-clean');
        const log = join(dir, 'clean.txt');
        const opened = agy(
            `case "$1" in\nacp) [ "$3" = --disable-telemetry ] || exit 2; exec "${process.execPath}" "${FAKE_AGENT}" ;;\nconversations) echo "$@" >> "${log}" ;;\n*) exit 2 ;;\nesac`,
            { FAKE_ACP_EFFORT: '1', FAKE_ACP_IMAGES: '1' }
        );

        expect(
            await antigravity.models!({ ...opened, args: ['acp', '--process-per-session', '--disable-telemetry'] })
        ).toEqual({
            state: 'ok',
            models: [
                { id: 'fast', name: 'Fast', isDefault: true, efforts: ['low', 'high'], defaultEffort: 'high' },
                { id: 'smart', name: 'Smart', efforts: ['low', 'high'], defaultEffort: 'high' },
            ],
            capabilities: { images: true, loadSession: false },
            fetchedAt: 42,
        });
        // The fake agent's first session is `fake-1`: that one conversation, and with `--yes` so it does not wait for an answer.
        expect(readFileSync(log, 'utf8').trim()).toBe('conversations clean --yes fake-1');
    });

    test('says why there are no models: signed out, or not answering', async () => {
        const signedOut = agy(`[ "$1" = acp ] || exit 2\nexec "${process.execPath}" "${FAKE_AGENT}"`, {
            FAKE_ACP_AUTH: '1',
        });

        expect(await antigravity.models!(signedOut)).toMatchObject({
            state: 'error',
            models: [],
            detail: 'Antigravity is not signed in: run agy acp --login in a terminal',
        });
        expect(await antigravity.models!(agy('exit 2'))).toMatchObject({ state: 'error', models: [] });
    });

    test('writes commit messages and PR descriptions over agy acp, selects light model options, and cleans up sessions', async () => {
        expect(antigravity.gitTextPriority).toBe(8);
        expect(antigravity.spec.settings?.map(setting => setting.id)).toContain('commitMessage');

        const dir = tempDir('clowdy-agy-text');
        const log = join(dir, 'text.jsonl');
        const server = join(dir, 'mock-agy-acp.ts');
        writeFileSync(
            server,
            `import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logPath = ${JSON.stringify(log)};
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let configOptions = [
    {
        id: 'model',
        type: 'select',
        category: 'model',
        currentValue: 'gemini-4-hydrogen',
        options: [
            { value: 'gemini-4-hydrogen', name: 'Hydrogen' },
            { value: 'gemini-4-carbon', name: 'Carbon' },
        ],
    },
    {
        id: 'thought_level',
        type: 'select',
        category: 'thought_level',
        currentValue: 'high',
        options: [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
        ],
    },
];

createInterface({ input: process.stdin }).on('line', line => {
    const req = JSON.parse(line);
    appendFileSync(logPath, JSON.stringify({ method: req.method, params: req.params }) + '\\n');
    if (req.method === 'initialize') {
        if (process.env.AGY_SIGNED_OUT === '1') {
            send({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'Authentication required' } });
            return;
        }
        send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1 } });
    } else if (req.method === 'session/new') {
        if (typeof req.params._meta?.antigravity?.systemPrompt?.append !== 'string') {
            send({ jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'Missing text-writing instructions' } });
            return;
        }
        send({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'agy-text-1', configOptions } });
    } else if (req.method === 'session/set_config_option') {
        configOptions = configOptions.map(opt =>
            opt.id === req.params.configId ? { ...opt, currentValue: req.params.value } : opt
        );
        send({ jsonrpc: '2.0', id: req.id, result: { configOptions } });
    } else if (req.method === 'session/prompt') {
        if (process.env.AGY_SLOW === '1') return;
        const text = process.env.AGY_PR === '1'
            ? '\`\`\`json\\n{"title":"Add retry","body":"Details"}\\n\`\`\`'
            : 'fix(daemon): retry failed probe';
        send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: req.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
        });
        send({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
    }
});
`
        );

        const cleanLog = join(dir, 'clean.txt');
        const launchLog = join(dir, 'launch.txt');
        const makeAgy = (extraEnv: Record<string, string> = {}) => {
            const bin = agy(
                `case "$1" in\nacp) echo "$*" >> "${launchLog}"; exec "${process.execPath}" "${server}" ;;\nconversations) echo "$@" >> "${cleanLog}" ;;\n*) exit 2 ;;\nesac`,
                extraEnv
            );
            return {
                program: bin.program,
                env: bin.env,
                args: ['acp', '--process-per-session', '--disable-telemetry'],
            };
        };

        const beforeStart: string[] = [];
        const commit = await antigravityCommitMessage(
            makeAgy(),
            'Write commit subject for diff',
            new AbortController().signal,
            10_000,
            () => beforeStart.push('started')
        );
        expect(beforeStart).toEqual(['started']);
        expect(commit).toBe('fix(daemon): retry failed probe');

        const events = readFileSync(log, 'utf8')
            .trim()
            .split('\n')
            .map(line => JSON.parse(line) as { method: string; params: Record<string, unknown> });
        expect(events[1]?.params._meta).toEqual({
            antigravity: {
                systemPrompt: {
                    append: expect.stringContaining(
                        'You write git commit messages. Reply with the single line asked for, nothing else.'
                    ),
                },
            },
        });
        expect(events[1]?.params.mcpServers).toEqual([]);
        expect(events.filter(e => e.method === 'session/set_config_option').map(e => e.params)).toEqual([
            { sessionId: 'agy-text-1', configId: 'model', value: 'gemini-4-carbon' },
            { sessionId: 'agy-text-1', configId: 'thought_level', value: 'low' },
        ]);
        expect(readFileSync(cleanLog, 'utf8').trim()).toBe('conversations clean --yes agy-text-1');

        const pr = await antigravityPullRequest(
            'Compare branch',
            makeAgy({ AGY_PR: '1' }),
            new AbortController().signal,
            10_000
        );
        expect(JSON.parse(pr)).toEqual({ title: 'Add retry', body: 'Details' });
        expect(readFileSync(launchLog, 'utf8').trim().split('\n')).toEqual([
            'acp --process-per-session --disable-telemetry',
            'acp --process-per-session --disable-telemetry',
        ]);

        await expect(
            antigravityCommitMessage(makeAgy({ AGY_SIGNED_OUT: '1' }), 'Prompt', new AbortController().signal, 10_000)
        ).rejects.toThrow(
            new GenerateFailure('failed', 'Antigravity is not signed in: run agy acp --login in a terminal')
        );

        await expect(
            antigravityPullRequest(
                'x'.repeat(COMPARISON_PROMPT_LIMIT + 1),
                makeAgy(),
                new AbortController().signal,
                10_000
            )
        ).rejects.toThrow(new PullRequestDescriptionError('too_large'));

        await expect(
            antigravityPullRequest('Compare branch', makeAgy({ AGY_SLOW: '1' }), new AbortController().signal, 150)
        ).rejects.toThrow(new PullRequestDescriptionError('timed_out'));
    });
});
