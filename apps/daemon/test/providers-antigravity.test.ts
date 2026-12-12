import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { antigravity, readAntigravityUsage } from '../src/providers/antigravity';
import { PROVIDERS } from '../src/providers/builtin';
import { updateCommand } from '../src/providers/updater';
import { FAKE_AGENT } from './acp-helpers';
import { cleanTempDirs, tempDir } from './helpers';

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
                durationMinutes: 300,
                usedPercent: 2,
                resetsAt: Date.parse('2026-12-03T03:00:00Z'),
            },
            {
                id: 'weekly',
                label: 'Week',
                kind: 'quota',
                durationMinutes: 10080,
                usedPercent: 9,
                resetsAt: Date.parse('2026-12-10T00:45:50Z'),
            },
            {
                id: 'session:claude-and-gpt-models',
                label: 'Session (Claude and GPT)',
                kind: 'scoped',
                durationMinutes: 300,
                usedPercent: 60,
                resetsAt: Date.parse('2026-12-03T03:00:00Z'),
            },
            {
                id: 'weekly:claude-and-gpt-models',
                label: 'Claude and GPT',
                kind: 'scoped',
                durationMinutes: 10080,
                usedPercent: 0,
            },
        ]);
        expect(readAntigravityUsage('Fetching usage...\n')).toEqual([]);
        // A reset that does not parse is left out, and a remainder past 100% does not make a negative use.
        expect(readAntigravityUsage('Gemini Models\tWeekly Limit Remaining\t120%\tsoon\n')).toEqual([
            { id: 'weekly', label: 'Week', kind: 'quota', durationMinutes: 10080, usedPercent: 0 },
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
                durationMinutes: 300,
                usedPercent: 2,
                resetsAt: Date.parse('2026-12-12T01:05:48Z'),
            },
            {
                id: 'weekly',
                label: 'Week',
                kind: 'quota',
                durationMinutes: 10080,
                usedPercent: 1,
                resetsAt: Date.parse('2026-12-18T20:05:48Z'),
            },
            {
                id: 'session:claude-and-gpt-models',
                label: 'Session (Claude and GPT)',
                kind: 'scoped',
                durationMinutes: 300,
                usedPercent: 20,
            },
            {
                id: 'weekly:claude-and-gpt-models',
                label: 'Claude and GPT',
                kind: 'scoped',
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
        });
        expect(await antigravity.read!({ ...agy('exit 0'), program: '/nonexistent/agy' })).toMatchObject({
            signIn: { status: 'unknown' },
        });
    });

    test('lists the model of a session it opens, with its thinking levels, and deletes the conversation that session made', async () => {
        const dir = tempDir('clowdy-agy-clean');
        const log = join(dir, 'clean.txt');
        const opened = agy(
            `case "$1" in\nacp) exec "${process.execPath}" "${FAKE_AGENT}" ;;\nconversations) echo "$@" >> "${log}" ;;\n*) exit 2 ;;\nesac`,
            { FAKE_ACP_EFFORT: '1', FAKE_ACP_IMAGES: '1' }
        );

        expect(await antigravity.models!(opened)).toEqual({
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
});
