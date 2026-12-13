import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { modelsOf, parseOptions } from '../src/providers/acp-options';
import { PROVIDERS } from '../src/providers/builtin';
import { hermes, hermesModels, providersOf, readHermesUpdateCheck, readHermesUsage } from '../src/providers/hermes';
import { ModelCatalog } from '../src/providers/models';
import { FAKE_AGENT } from './acp-helpers';
import { cleanTempDirs, tempDir } from './helpers';

import type { AgentRegistry } from '../src/engine/acp/registry';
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

/**
 * A `hermes` whose `session/new` answers `result` after `delayMs`. With `coldStart` the first `session/new` it ever gets
 * is never answered and the later ones are: a first start that outlasts the deadline of the read.
 */
function slowHermes(result: unknown, delayMs: number, coldStart = false): ProbeContext {
    const context = fakeHermes({});
    const agent = join(context.cwd, 'agent.js');
    const started = join(context.cwd, 'started');

    writeFileSync(
        agent,
        [
            "const fs = require('node:fs');",
            "const readline = require('node:readline');",
            "const send = message => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));",
            "readline.createInterface({ input: process.stdin }).on('line', line => {",
            '    const request = JSON.parse(line);',
            "    if (request.method === 'initialize') send({ id: request.id, result: {} });",
            "    else if (request.method === 'session/new') {",
            `        if (${coldStart} && !fs.existsSync(${JSON.stringify(started)})) return fs.writeFileSync(${JSON.stringify(started)}, '');`,
            `        setTimeout(() => send({ id: request.id, result: ${JSON.stringify(result)} }), ${delayMs});`,
            '    }',
            '});',
            '',
        ].join('\n')
    );
    writeFileSync(context.program, `#!/bin/sh\nexec "${process.execPath}" "${agent}"\n`);

    return context;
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
        const signedIn = fakeHermes({ FAKE_ACP_HERMES_MODES: '1', FAKE_ACP_EFFORT: '1', FAKE_ACP_IMAGES: '1' });

        expect(await hermes.models!(signedIn)).toEqual({
            state: 'ok',
            models: [
                { id: 'fast', name: 'Fast', isDefault: true, efforts: ['low', 'high'], defaultEffort: 'high' },
                { id: 'smart', name: 'Smart', efforts: ['low', 'high'], defaultEffort: 'high' },
            ],
            capabilities: { images: true, loadSession: false },
            fetchedAt: 42,
        });
        expect(await hermes.read!(signedIn)).toMatchObject({
            signIn: { status: 'signed-in' },
            usage: { state: 'unavailable', windows: [] },
        });
    });

    test('returns readable Claude names after a delayed session while retaining the selectable ids', async () => {
        const result = await hermes.models!(slowHermes(SIGNED_IN, 150));

        expect(result.state).toBe('ok');
        expect(result.models.map(({ id, name }) => ({ id, name }))).toEqual([
            { id: 'auto:anthropic/claude-opus-4.6', name: 'Auto · anthropic/claude-opus-4.6' },
            { id: 'anthropic:claude-opus-5-5', name: 'Anthropic: Claude Opus 5.5' },
            { id: 'anthropic:claude-sonnet-5-5', name: 'Anthropic: Claude Sonnet 5.5' },
        ]);
    });

    test('reads every Claude row of the recorded Anthropic inventory, dated ones too, and keeps each id', async () => {
        const rows = [
            ['claude-fable-5-2', 'Claude Fable 5.2'],
            ['claude-fable-5', 'Claude Fable 5'],
            ['claude-haiku-5-5', 'Claude Haiku 5.5'],
            ['claude-opus-4-8', 'Claude Opus 4.8'],
            ['claude-opus-4-5-20251101', 'Claude Opus 4.5 (2025-11-01)'],
            ['claude-sonnet-4-5-20250929', 'Claude Sonnet 4.5 (2025-09-29)'],
            ['claude-opus-4-20250514', 'Claude Opus 4 (2025-05-14)'],
            ['claude-sonnet-4-20250514', 'Claude Sonnet 4 (2025-05-14)'],
            ['claude-haiku-4-5-20251001', 'Claude Haiku 4.5 (2025-10-01)'],
        ] as const;
        const inventory = {
            configOptions: [
                {
                    id: 'model',
                    category: 'model',
                    type: 'select',
                    currentValue: `anthropic:${rows[0][0]}`,
                    options: rows.map(([id]) => ({ name: `Anthropic · ${id}`, value: `anthropic:${id}` })),
                },
            ],
        };
        const result = await hermes.models!(slowHermes(inventory, 0));

        expect(result.models.map(({ id, name }) => ({ id, name }))).toEqual(
            rows.map(([id, name]) => ({ id: `anthropic:${id}`, name: `Anthropic: ${name}` }))
        );
        // A date is never read as a minor version, and no two rows read alike.
        expect(new Set(result.models.map(model => model.name)).size).toBe(rows.length);
    });

    test('leaves a name that is not Anthropic Claude as Hermes spelled it', async () => {
        const names = [
            'OpenRouter · anthropic/claude-sonnet-4.6',
            'Nous · Hermes-4-405B',
            'my-local-model',
            'Anthropic · claude-next-6',
        ];
        const inventory = {
            configOptions: [
                {
                    id: 'model',
                    category: 'model',
                    type: 'select',
                    currentValue: 'a:0',
                    options: names.map((name, index) => ({ name, value: `a:${index}` })),
                },
            ],
        };
        const result = await hermes.models!(slowHermes(inventory, 0));

        expect(result.models.map(model => model.name)).toEqual(names);
    });

    test('says a Hermes that did not answer in time did not, and lists the models when asked again', async () => {
        const context = slowHermes(SIGNED_IN, 0, true);
        const catalog = new ModelCatalog({
            registry: { probeTarget: async () => context, nameOf: () => 'Hermes Agent' } as unknown as AgentRegistry,
            providers: [{ ...hermes, models: probe => hermesModels(probe, 1_500) }],
        });

        // The cold first read never answers: the person is told so, and the answer is not kept.
        expect(await catalog.get('hermes')).toEqual({
            state: 'error',
            models: [],
            detail: 'Hermes did not answer in time',
            detailMessage: { key: 'daemon_provider_timeout', values: { name: 'Hermes' } },
        });

        const again = await catalog.get('hermes');

        expect(again.state).toBe('ok');
        expect(again.models.map(model => model.id)).toEqual([
            'auto:anthropic/claude-opus-4.6',
            'anthropic:claude-opus-5-5',
            'anthropic:claude-sonnet-5-5',
        ]);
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
        expect(
            readHermesUsage('Current week: 75% remaining\nCurrent session: 38% remaining\n').map(window => window.id)
        ).toEqual(['session', 'weekly']);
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
