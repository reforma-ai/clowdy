import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { modelsOf, parseOptions } from '../src/providers/acp-options';
import { PROVIDERS } from '../src/providers/builtin';
import { hermes, providersOf, readHermesUpdateCheck, readHermesUsage } from '../src/providers/hermes';
import { FAKE_AGENT } from './acp-helpers';
import { cleanTempDirs, tempDir } from './helpers';

import type { ProbeContext } from '../src/providers/types';

afterAll(cleanTempDirs);

/** What `hermes usage` printed on 2026-12-02 with Anthropic as the provider. */
const USAGE = [
    '📈 Account limits',
    'Provider: anthropic',
    'Current session: 38% remaining (62% used) • resets in 2h 20m (2026-12-03 00:30 -03)',
    'Current week: 75% remaining (25% used) • resets in 5d 13h (2026-12-08 12:00 -03)',
    '',
].join('\n');

/** A `hermes` that is the fake ACP agent, so `hermes acp` opens a session the way the real one does, and `hermes usage` prints `usage`. */
function fakeHermes(env: Record<string, string>, usage = ''): ProbeContext {
    const dir = tempDir('clowdy-hermes');
    const program = join(dir, 'hermes');

    writeFileSync(
        program,
        `#!/bin/sh\ncase "$1" in\nacp) exec "${process.execPath}" "${FAKE_AGENT}" ;;\nusage) cat <<'EOF'\n${usage}EOF\n;;\n*) exit 2 ;;\nesac\n`
    );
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

/** What `session/new` of Hermes 0.23.6 reported on a machine with an Anthropic login, cut to three models (run on 2026-12-02). */
const SIGNED_IN = {
    configOptions: [
        {
            id: 'edit_approval_policy',
            category: 'mode',
            type: 'select',
            currentValue: 'ask',
            options: [
                { name: 'Default', value: 'ask' },
                { name: 'Accept Edits', value: 'workspace_session' },
                { name: "Don't Ask", value: 'session' },
            ],
        },
        {
            id: 'model',
            category: 'model',
            type: 'select',
            currentValue: 'auto:anthropic/claude-opus-4.6',
            options: [
                { name: 'Auto · anthropic/claude-opus-4.6', value: 'auto:anthropic/claude-opus-4.6' },
                { name: 'Anthropic · claude-opus-5-5', value: 'anthropic:claude-opus-5-5' },
                { name: 'Anthropic · claude-sonnet-5-5', value: 'anthropic:claude-sonnet-5-5' },
            ],
        },
        {
            id: 'reasoning_effort',
            category: 'thought_level',
            type: 'select',
            currentValue: 'medium',
            options: ['none', 'low', 'medium', 'high', 'ultra'].map(value => ({ name: value, value })),
        },
    ],
};

/** The same with no provider: no `model`, and `default` first among the levels. */
const SIGNED_OUT = {
    configOptions: [
        SIGNED_IN.configOptions[0],
        {
            ...SIGNED_IN.configOptions[2],
            currentValue: 'default',
            options: ['default', 'low', 'high'].map(value => ({ name: value, value })),
        },
    ],
};

describe('Hermes Agent provider', () => {
    test('is registered with the commands the CLI has', () => {
        expect(PROVIDERS).toContain(hermes);
        expect(hermes.spec).toMatchObject({
            programs: ['hermes'],
            launch: { kind: 'binary', args: ['acp'] },
            login: 'hermes model',
            compact: '/compress',
        });
        // Hermes gives two titles, the start of the message and then a model-written one a second later: both go to the chat's checks, and its one switch is the commit message provider choice.
        expect(hermes.spec.settings?.map(setting => setting.id)).toEqual(['commitMessage']);
        expect(hermes.login).toEqual({ args: ['auth', 'add', 'nous', '--type', 'oauth', '--no-browser'] });
        expect(hermes.updater).toMatchObject({ args: ['update', '--yes'], check: { args: ['update', '--check'] } });
    });

    test('lists the models of the session, each with the levels, and drops the level that means none', () => {
        expect(modelsOf(parseOptions(SIGNED_IN))).toEqual([
            {
                id: 'auto:anthropic/claude-opus-4.6',
                name: 'Auto · anthropic/claude-opus-4.6',
                isDefault: true,
                efforts: ['none', 'low', 'medium', 'high', 'ultra'],
                defaultEffort: 'medium',
            },
            {
                id: 'anthropic:claude-opus-5-5',
                name: 'Anthropic · claude-opus-5-5',
                efforts: ['none', 'low', 'medium', 'high', 'ultra'],
                defaultEffort: 'medium',
            },
            {
                id: 'anthropic:claude-sonnet-5-5',
                name: 'Anthropic · claude-sonnet-5-5',
                efforts: ['none', 'low', 'medium', 'high', 'ultra'],
                defaultEffort: 'medium',
            },
        ]);
        expect(modelsOf(parseOptions(SIGNED_OUT))).toBeUndefined();
        expect(modelsOf(parseOptions({ configOptions: 'nonsense' }))).toBeUndefined();
    });

    test('reads the models and the sign-in from a session it opens with no prompt', async () => {
        const signedIn = fakeHermes({ FAKE_ACP_HERMES_MODES: '1', FAKE_ACP_EFFORT: '1' });

        expect(await hermes.models!(signedIn)).toEqual({
            state: 'ok',
            models: [
                { id: 'fast', name: 'Fast', isDefault: true, efforts: ['low', 'high'], defaultEffort: 'high' },
                { id: 'smart', name: 'Smart', efforts: ['low', 'high'], defaultEffort: 'high' },
            ],
            fetchedAt: 42,
        });
        expect(await hermes.read!(signedIn)).toMatchObject({
            signIn: { status: 'signed-in' },
            usage: { state: 'unavailable', windows: [] },
        });
    });

    test('says signed out, and why there are no models, when the session has no model option', async () => {
        const signedOut = fakeHermes({ FAKE_ACP_HERMES_MODES: '1', FAKE_ACP_NO_MODEL: '1' });

        expect(await hermes.read!(signedOut)).toMatchObject({ signIn: { status: 'signed-out' } });
        expect(await hermes.models!(signedOut)).toMatchObject({
            state: 'error',
            models: [],
            detail: expect.stringContaining('hermes model'),
        });
    });

    test('does not call a program that would not start a session signed out', async () => {
        const broken = fakeHermes({});

        writeFileSync(broken.program, '#!/bin/sh\nexit 2\n');

        expect(await hermes.read!(broken)).toMatchObject({ signIn: { status: 'unknown' }, usage: { state: 'error' } });
        expect(await hermes.models!(broken)).toMatchObject({ state: 'error', models: [] });
    });

    test('reads the account limits of hermes usage as windows', () => {
        expect(readHermesUsage(USAGE)).toEqual([
            {
                id: 'session',
                label: 'Session',
                kind: 'quota',
                usedPercent: 62,
                resetsAt: Date.parse('2026-12-03T00:30:00-03:00'),
            },
            {
                id: 'weekly',
                label: 'Week',
                kind: 'quota',
                usedPercent: 25,
                resetsAt: Date.parse('2026-12-08T12:00:00-03:00'),
            },
        ]);
        // Another window is scoped by its own name, the used share comes from the remainder when it is not printed, and a reset that is not there is left out.
        expect(readHermesUsage('Current week (Sonnet): 90% remaining\n')).toEqual([
            { id: 'week-sonnet', label: 'week (Sonnet)', kind: 'scoped', usedPercent: 10 },
        ]);
        expect(readHermesUsage("No account usage available for provider 'auto'.\n")).toEqual([]);
    });

    test('shows the limits in the read when a provider is there, and none when it is not or Hermes has none to show', async () => {
        const env = { FAKE_ACP_HERMES_MODES: '1', FAKE_ACP_EFFORT: '1' };

        expect(await hermes.read!(fakeHermes(env, USAGE))).toMatchObject({
            signIn: { status: 'signed-in' },
            usage: { state: 'ok', fetchedAt: 42, windows: [{ id: 'session', usedPercent: 62 }, { id: 'weekly' }] },
        });
        expect(await hermes.read!(fakeHermes(env, "No account usage available for provider 'auto'.\n"))).toMatchObject({
            signIn: { status: 'signed-in' },
            usage: { state: 'unavailable', windows: [] },
        });
        expect(await hermes.read!(fakeHermes({ ...env, FAKE_ACP_NO_MODEL: '1' }, USAGE))).toMatchObject({
            signIn: { status: 'signed-out' },
            usage: { state: 'unavailable', windows: [] },
        });
    });

    test('asks for the edit policy the preset names, and Clowdy answers for full', () => {
        const permissions = hermes.permissions!;

        expect(permissions.apply('ask')).toEqual({ mode: 'ask', strictMode: true, answer: 'ask' });
        expect(permissions.apply('accept-edits')).toEqual({
            mode: 'workspace_session',
            strictMode: true,
            answer: 'ask',
        });
        expect(permissions.apply('full')).toEqual({ answer: 'allow' });
    });

    test('names the providers a Hermes has, not its own Auto', () => {
        expect(providersOf(modelsOf(parseOptions(SIGNED_IN))!.map(model => model.name))).toEqual(['Anthropic']);
        expect(providersOf(['Fast', 'Smart'])).toEqual([]);
    });

    test('reads the check only when Hermes says it is current', () => {
        expect(
            readHermesUpdateCheck(
                '→ Update channel: stable\n✓ Up to date with the latest release (stable v0.23.6 (a6d60eda2aa6)).\n'
            )
        ).toEqual({ latestVersion: '0.23.6', updateAvailable: false });
        expect(readHermesUpdateCheck('A new release is available: v0.24.0')).toBeUndefined();
        expect(readHermesUpdateCheck('')).toBeUndefined();
    });

    test('reads the newest release from the repository', async () => {
        const reply = (body: unknown, ok = true) =>
            (async () => ({ ok, json: async () => body })) as unknown as typeof fetch;
        const signal = new AbortController().signal;

        expect(await hermes.latestRelease!(reply({ tag_name: 'v0.23.6' }), signal)).toBe('0.23.6');
        await expect(hermes.latestRelease!(reply({ tag_name: 'nightly' }), signal)).rejects.toThrow(
            'Invalid Hermes release'
        );
        await expect(hermes.latestRelease!(reply({}, false), signal)).rejects.toThrow('Cannot read the Hermes release');
    });
});
