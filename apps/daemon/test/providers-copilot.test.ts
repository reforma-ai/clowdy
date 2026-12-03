import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { applyChoices } from '../src/engine/acp/conversation';
import { AgentRegistry } from '../src/engine/acp/registry';
import { PROVIDERS } from '../src/providers/builtin';
import { copilot } from '../src/providers/copilot';
import { clientPermissions } from '../src/providers/permissions';
import { collect, quietDiscovery, rig, textOf } from './acp-helpers';
import { cleanTempDirs, tempDir } from './helpers';

import type { ConfigChange, SelectOption } from '../src/engine/acp/conversation';
import type { ResolvedAgent } from '../src/engine/acp/registry';

const AGENT = 'https://agentclientprotocol.com/protocol/session-modes#agent';
afterAll(cleanTempDirs);

/** What `session/new` of Copilot 1.0.119 reported: the working mode, and the permission policy under a category of its own. */
const options = (allowAll = 'off'): SelectOption[] => [
    {
        id: 'mode',
        category: 'mode',
        currentValue: AGENT,
        choices: ['agent', 'plan', 'autopilot'].map(value => ({
            value: AGENT.replace('#agent', `#${value}`),
            name: value[0]!.toUpperCase() + value.slice(1),
        })),
    },
    {
        id: 'allow_all',
        category: 'permissions',
        currentValue: allowAll,
        choices: [
            { value: 'off', name: 'Manual' },
            { value: 'auto', name: 'Assisted' },
            { value: 'on', name: 'Allow All' },
        ],
    },
];

/** Runs `applyChoices` the way a run does for `preset` and gives back what it sent. */
async function choose(preset: 'ask' | 'auto' | 'full', from: SelectOption[]): Promise<ConfigChange[]> {
    const sent: ConfigChange[] = [];
    const plan = copilot.permissions!.apply(preset);

    await applyChoices({
        agent: 'GitHub Copilot CLI',
        options: from,
        mode: plan.mode,
        strictMode: plan.strictMode,
        set: async change => {
            sent.push(change);

            return from.map(option =>
                option.id === change.configId ? { ...option, currentValue: change.value } : option
            );
        },
    });

    return sent;
}

describe('GitHub Copilot CLI provider', () => {
    test('declares what was seen of the CLI and nothing it did not show', () => {
        expect(PROVIDERS).toContain(copilot);
        expect(copilot.spec).toMatchObject({
            programs: ['copilot'],
            launch: { kind: 'binary', args: ['--acp'] },
            login: 'copilot login',
            compact: '/compact',
            clientMeta: { 'github.com/copilot': { interactive: true } },
        });
        // Copilot gives one title, the start of the first message, which the chat refuses; its one switch is the commit message provider choice.
        expect(copilot.spec.settings?.map(setting => setting.id)).toEqual(['commitMessage']);
        expect(copilot.login).toEqual({ args: ['login', '--device-code'] });
        // The sign-in check has its own home; model discovery uses the chat's home.
        expect(copilot.read).toBeDefined();
        expect(copilot.models).toBeDefined();
    });

    test('offers the policies the CLI has, in place of the generic pair', () => {
        expect(copilot.permissions!.presets.map(preset => preset.id)).toEqual(['ask', 'auto', 'full']);
        // The default is what it always was: the generic pair's.
        expect(copilot.permissions!.default).toBe(clientPermissions.default);
        expect(copilot.permissions!.apply('ask')).toEqual({ mode: 'off', answer: 'ask' });
        expect(copilot.permissions!.apply('auto')).toEqual({ mode: 'auto', strictMode: true, answer: 'ask' });
        expect(copilot.permissions!.apply('full')).toEqual({ mode: 'on', answer: 'allow' });
    });

    test('sets its permission policy and leaves its working mode alone', async () => {
        expect(await choose('auto', options())).toEqual([{ configId: 'allow_all', value: 'auto', unchanged: false }]);
        expect(await choose('full', options())).toEqual([{ configId: 'allow_all', value: 'on', unchanged: false }]);
        // A session that is on a policy already is not asked again; one that was left on Allow All goes back.
        expect(await choose('ask', options())).toEqual([]);
        expect(await choose('ask', options('on'))).toEqual([{ configId: 'allow_all', value: 'off', unchanged: false }]);
    });

    test('refuses to start on Approve for me when the CLI offers no such policy', async () => {
        const withoutAuto = options().map(option =>
            option.id === 'allow_all'
                ? { ...option, choices: option.choices.filter(choice => choice.value !== 'auto') }
                : option
        );

        await expect(choose('auto', withoutAuto)).rejects.toThrow('does not offer the required permission mode "auto"');
        // The other presets keep what the CLI has, as before.
        expect(await choose('ask', [])).toEqual([]);
    });

    test('a run on the permission option of a Copilot-shaped agent ends on the requested policy', async () => {
        for (const preset of ['ask', 'auto', 'full'] as const) {
            const candidate = rig({ protocol: 'v1', agentEnv: { FAKE_ACP_COPILOT: '1' } });

            try {
                const resolve = candidate.registry.resolve.bind(candidate.registry);

                candidate.registry.resolve = async id => {
                    const found = await resolve(id);

                    return found.ok
                        ? {
                              ok: true,
                              agent: {
                                  ...found.agent,
                                  permission: { preset, ...copilot.permissions!.apply(preset) },
                              },
                          }
                        : found;
                };

                const { session } = candidate.start('choice');
                const events = await collect(session);

                await session.close();

                expect(JSON.parse(textOf(events))).toMatchObject(
                    preset === 'ask' ? { sets: 0 } : { sets: 1, mode: preset === 'auto' ? 'auto' : 'on' }
                );
            } finally {
                candidate.stop();
            }
        }
    });

    describe('a run on a model the session does not advertise', () => {
        /** A run of the fake agent with Copilot's strict model selection (or without it) that asks for `model`; `error` is what the run ended with, `answered` whether the agent got the prompt. */
        async function run(
            model: string | undefined,
            {
                strict = true,
                protocol = 'v1' as 'v1' | 'v2',
                env,
                resume,
                prompt = 'hello',
                permission,
                settings,
            }: {
                strict?: boolean;
                protocol?: 'v1' | 'v2';
                env?: Record<string, string>;
                resume?: string;
                prompt?: string;
                permission?: ResolvedAgent['permission'];
                /** The model settings the agent has, in place of Copilot's. */
                settings?: Pick<ResolvedAgent, 'strictModelSelection' | 'resumeModelConfigId'>;
            } = {}
        ) {
            const candidate = rig({ protocol, agentEnv: env });
            const resolve = candidate.registry.resolve.bind(candidate.registry);
            candidate.registry.resolve = async id => {
                const result = await resolve(id);

                return result.ok
                    ? {
                          ...result,
                          agent: {
                              ...result.agent,
                              ...(strict &&
                                  (settings ?? {
                                      strictModelSelection: copilot.spec.strictModelSelection,
                                      resumeModelConfigId: copilot.spec.resumeModelConfigId,
                                  })),
                              ...(permission && { permission }),
                          },
                      }
                    : result;
            };

            try {
                const { session } = candidate.start(prompt, {
                    ...(model && { model }),
                    ...(resume && { resumeSessionId: resume }),
                });
                const events = await collect(session);
                await session.close();

                return {
                    error: events.find(event => event.type === 'error'),
                    answered: textOf(events).length > 0,
                    text: textOf(events),
                };
            } finally {
                candidate.stop();
            }
        }

        test('is refused before the prompt, with the model named', async () => {
            const stale = await run('retired');

            expect(stale.error).toMatchObject({
                message: expect.stringContaining('does not offer the selected model "retired"'),
            });
            expect(stale.answered).toBe(false);
            // The same agent answers when the model is offered, and answers on its own choice when the run is not strict: only the setting makes the difference.
            expect(await run('smart')).toMatchObject({ error: undefined, answered: true });
            expect((await run('retired', { strict: false })).answered).toBe(true);
        });

        test('is refused on a resumed session that lists other models, and on ACP v2', async () => {
            const resumed = await run('retired', { env: { FAKE_ACP_RESUME: 'load' }, resume: 'old' });

            expect(resumed.error).toMatchObject({ message: expect.stringContaining('"retired"') });
            expect(resumed.answered).toBe(false);
            expect((await run('retired', { protocol: 'v2' })).error).toMatchObject({
                message: expect.stringContaining('"retired"'),
            });
            expect((await run('smart', { protocol: 'v2' })).answered).toBe(true);
        });

        test('is refused on a resumed session that lists no models: it cannot show that it runs the model selected now', async () => {
            const resumedWithoutModels = { FAKE_ACP_NO_MODEL: '1', FAKE_ACP_RESUME: 'load' };
            const refused = await run('smart', { env: resumedWithoutModels, resume: 'old' });

            expect(refused.error).toMatchObject({
                message: expect.stringContaining('does not offer the selected model "smart"'),
            });
            expect(refused.answered).toBe(false);
            // A new session that lists none cannot take the model either.
            expect((await run('smart', { env: { FAKE_ACP_NO_MODEL: '1' } })).error).toMatchObject({
                message: expect.stringContaining('"smart"'),
            });
            // The setting is Copilot's own: an agent without it goes on, as every other provider does.
            expect(await run('smart', { env: resumedWithoutModels, resume: 'old', strict: false })).toMatchObject({
                error: undefined,
                answered: true,
            });
        });

        test('continues a resumed session with no listed models only when the change confirms the requested model', async () => {
            const env = { FAKE_ACP_NO_MODEL: '1', FAKE_ACP_RESUME: 'load', FAKE_ACP_CONFIRM_HIDDEN_MODEL: '1' };
            const confirmed = await run('smart', { env, resume: 'old', prompt: 'choice' });
            expect(confirmed.error).toBeUndefined();
            expect(JSON.parse(confirmed.text)).toMatchObject({ model: 'smart' });

            const unavailable = await run('retired', { env, resume: 'old' });
            expect(unavailable.error).toMatchObject({ message: expect.stringContaining('"retired"') });
            expect(unavailable.answered).toBe(false);
        });

        test('applies permissions from the options returned after confirming a resumed model', async () => {
            const result = await run('smart', {
                env: {
                    FAKE_ACP_NO_OPTIONS: '1',
                    FAKE_ACP_RESUME: 'load',
                    FAKE_ACP_CONFIRM_HIDDEN_MODEL: '1',
                    FAKE_ACP_COPILOT: '1',
                },
                permission: { preset: 'full', mode: 'on', answer: 'allow' },
                resume: 'old',
                prompt: 'choice',
            });
            expect(result.error).toBeUndefined();
            expect(JSON.parse(result.text)).toMatchObject({ model: 'smart', mode: 'on' });
        });

        test('keeps the options of the resumed session that the answer to that change leaves out', async () => {
            // The session lists its permission policy but not its models; the answer to the change lists only the model.
            const result = await run('smart', {
                env: {
                    FAKE_ACP_NO_MODEL: '1',
                    FAKE_ACP_RESUME: 'load',
                    FAKE_ACP_CONFIRM_HIDDEN_MODEL: 'model-only',
                    FAKE_ACP_COPILOT: '1',
                },
                permission: { preset: 'full', mode: 'on', answer: 'allow' },
                resume: 'old',
                prompt: 'choice',
            });

            expect(result.error).toBeUndefined();
            expect(JSON.parse(result.text)).toMatchObject({ model: 'smart', mode: 'on' });
        });

        test('holds the agent to the model only where the run is strict about it', async () => {
            const env = { FAKE_ACP_NO_MODEL: '1', FAKE_ACP_RESUME: 'load', FAKE_ACP_CONFIRM_HIDDEN_MODEL: 'noop' };
            // The change is not even tried without strict selection: the session goes on as it is, as any other provider's does.
            const lax = await run('smart', {
                env,
                resume: 'old',
                settings: { resumeModelConfigId: 'model' },
            });

            expect(lax.error).toBeUndefined();
            expect(lax.answered).toBe(true);
            // The same agent with strict selection is refused.
            expect((await run('smart', { env, resume: 'old' })).error).toBeDefined();
        });

        test('does not take the answer to that change for the model unless the answer says so', async () => {
            const hidden = { FAKE_ACP_NO_MODEL: '1', FAKE_ACP_RESUME: 'load' };
            // The agent acknowledges the change and stays on `fast` (what Copilot did with a value it does not list), and its answer shows it.
            const ignored = await run('smart', {
                env: { ...hidden, FAKE_ACP_CONFIRM_HIDDEN_MODEL: 'noop' },
                resume: 'old',
            });
            // The agent refuses the value: the run says what it says for any model that is not offered, not the agent's words.
            const refused = await run('retired', {
                env: { ...hidden, FAKE_ACP_CONFIRM_HIDDEN_MODEL: 'reject' },
                resume: 'old',
            });
            // The agent answers with no options at all, or without the model option.
            const silent = await run('smart', { env: hidden, resume: 'old' });

            for (const [result, model] of [
                [ignored, 'smart'],
                [refused, 'retired'],
                [silent, 'smart'],
            ] as const) {
                expect(result.error).toMatchObject({
                    message: expect.stringContaining(`does not offer the selected model "${model}"`),
                });
                expect(result.answered).toBe(false);
            }
        });

        test('tries that change on a resumed session only: a new session that lists no models is refused', async () => {
            const env = { FAKE_ACP_NO_MODEL: '1', FAKE_ACP_CONFIRM_HIDDEN_MODEL: '1' };

            expect((await run('smart', { env })).error).toMatchObject({
                message: expect.stringContaining('does not offer the selected model "smart"'),
            });
            // An agent without the setting does not try it on a resumed one either.
            const withoutSetting = await run('smart', {
                env: { ...env, FAKE_ACP_RESUME: 'load' },
                resume: 'old',
                strict: false,
            });
            expect(withoutSetting.error).toBeUndefined();
        });

        test('puts a resumed session on the model that is selected now, and leaves a run that names none alone', async () => {
            // The session was on `fast` when it was saved; the person chose `smart` since.
            const resumed = await run('smart', { env: { FAKE_ACP_RESUME: 'load' }, resume: 'old', prompt: 'choice' });

            expect(resumed.error).toBeUndefined();
            expect(JSON.parse(resumed.text)).toMatchObject({ model: 'smart' });
            // A run with no explicit model keeps whatever the session is on, also where the session lists no models.
            const environments: Record<string, string>[] = [
                {},
                { FAKE_ACP_NO_MODEL: '1' },
                { FAKE_ACP_NO_MODEL: '1', FAKE_ACP_RESUME: 'load' },
            ];

            for (const env of environments) {
                expect(await run(undefined, { env, ...(env.FAKE_ACP_RESUME && { resume: 'old' }) })).toMatchObject({
                    error: undefined,
                    answered: true,
                });
            }
        });
    });
});

/** What the fake program does: how it answers `session/new`, and a file that gets one line for each session it opens. */
interface ProbeBehaviour {
    error?: { code: number; message: string };
    opened?: string;
    env?: Record<string, string>;
}

/** A small ACP program answers `session/new` with the supplied session (or error) and gives `{}` to every other call. */
function modelProbe(session: unknown, { error, opened, env }: ProbeBehaviour = {}) {
    const dir = tempDir('copilot-models');
    const program = join(dir, 'copilot');
    writeFileSync(
        program,
        `#!${process.execPath}\n` +
            `import { appendFileSync } from 'node:fs';\nimport { createInterface } from 'node:readline';\n` +
            `const session = ${JSON.stringify(session)};\nconst error = ${JSON.stringify(error ?? null)};\nconst opened = ${JSON.stringify(opened ?? null)};\n` +
            `for await (const line of createInterface({input:process.stdin})) { const m = JSON.parse(line);\n` +
            `if (m.method === 'session/new' && opened) appendFileSync(opened, 'x');\n` +
            `const reply = m.method === 'session/new' && error ? { error } : { result: m.method === 'session/new' ? session : {} };\n` +
            `console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,...reply})); }\n`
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
        dir,
    };
}

const modelOption = (currentValue: string, rows: unknown[]) => ({
    sessionId: 'one',
    configOptions: [{ type: 'select', id: 'model', category: 'model', currentValue, options: rows }],
});

const opens = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').length : 0);

describe('Copilot model discovery', () => {
    test('resolves Copilot with strict selection enabled', async () => {
        const context = modelProbe({});
        const registry = new AgentRegistry({ discovery: quietDiscovery({ PATH: context.dir, HOME: context.dir }) });
        const result = await registry.resolve('copilot');
        expect(result.ok && result.agent.strictModelSelection).toBe(true);
        expect(result.ok && result.agent.resumeModelConfigId).toBe('model');
    });
    test('deduplicates the current Auto model returned by the real-home ACP session', async () => {
        const context = modelProbe({
            sessionId: 'one',
            configOptions: [
                {
                    type: 'select',
                    category: 'model',
                    currentValue: 'auto',
                    options: [
                        { value: 'auto', name: 'Auto' },
                        { value: 'auto', name: 'Auto', _meta: { copilotEnablement: 'enabled' } },
                    ],
                },
            ],
        });
        expect(await copilot.models!(context)).toEqual({
            state: 'ok',
            models: [{ id: 'auto', name: 'Auto', isDefault: true }],
            fetchedAt: 42,
        });
    });

    test('omits an unconfirmed Auto choice and disabled models', async () => {
        const context = modelProbe({
            sessionId: 'one',
            configOptions: [
                {
                    type: 'select',
                    category: 'model',
                    currentValue: 'local',
                    options: [
                        { value: 'auto', name: 'Auto' },
                        { value: 'local', name: 'Local', _meta: { copilotEnablement: 'enabled' } },
                        { value: 'blocked', name: 'Blocked', _meta: { copilotEnablement: 'disabled' } },
                    ],
                },
            ],
        });
        expect(await copilot.models!(context)).toEqual({
            state: 'ok',
            models: [{ id: 'local', name: 'Local', isDefault: true }],
            fetchedAt: 42,
        });
    });

    test('lists the models inside groups, as the engine applies them, and keeps the first row of an id', async () => {
        const context = modelProbe(
            modelOption('b', [
                {
                    group: 'one',
                    name: 'One',
                    options: [
                        { value: 'a', name: 'A' },
                        { value: 'b', name: 'B' },
                    ],
                },
                { value: 'c', name: 'C' },
                { value: 'a', name: 'Again' },
            ])
        );
        expect(await copilot.models!(context)).toEqual({
            state: 'ok',
            models: [
                { id: 'a', name: 'A' },
                { id: 'b', name: 'B', isDefault: true },
                { id: 'c', name: 'C' },
            ],
            fetchedAt: 42,
        });
    });

    test('offers only what a chat can apply: every listed model is found by the engine, and none else is', async () => {
        const session = modelOption('a', [
            { value: 'a', name: 'A' },
            { value: 'b', name: 'B' },
            { value: 'gone', name: 'Gone', _meta: { copilotEnablement: 'disabled' } },
        ]);
        const listed = (await copilot.models!(modelProbe(session))).models.map(model => model.id);
        const select: SelectOption[] = [
            {
                id: 'model',
                category: 'model',
                currentValue: 'a',
                choices: session.configOptions[0]!.options.map(row => ({
                    value: (row as { value: string }).value,
                    name: (row as { name: string }).name,
                })),
            },
        ];
        const applied = async (model: string, strictModel?: boolean) => {
            const sent: ConfigChange[] = [];
            await applyChoices({
                agent: 'GitHub Copilot CLI',
                options: select,
                model,
                strictModel,
                set: async change => {
                    sent.push(change);

                    return select;
                },
            });

            return sent;
        };

        expect(listed).toEqual(['a', 'b']);
        expect(await applied('b')).toEqual([{ configId: 'model', value: 'b', unchanged: false }]);
        // A model the session stopped advertising is not sent and not an error unless the run is strict: the run goes on with Copilot's own choice (`applyChoices`, shared engine code).
        expect(await applied('retired')).toEqual([]);
        await expect(applied('retired', true)).rejects.toThrow('does not offer the selected model "retired"');
    });

    test('reports unavailable when the session has no model option or every model is disabled', async () => {
        expect(await copilot.models!(modelProbe({ sessionId: 'one', configOptions: [] }))).toMatchObject({
            state: 'unavailable',
            models: [],
        });
        expect(
            await copilot.models!(
                modelProbe(modelOption('a', [{ value: 'a', name: 'A', _meta: { copilotEnablement: 'disabled' } }]))
            )
        ).toMatchObject({ state: 'unavailable', models: [] });
    });

    test('does not substitute the first advertised model when the current model is missing', async () => {
        const context = modelProbe(modelOption('missing', [{ value: 'other', name: 'Other' }]));
        expect(await copilot.models!(context)).toEqual({
            state: 'unavailable',
            models: [],
            detail: 'Copilot did not offer the model it starts on',
        });
    });

    test('opens no second session for a result with nothing to pick, until ten minutes pass or the home changes', async () => {
        const dir = tempDir('copilot-models-log');
        const opened = join(dir, 'opened');
        let at = 1_000;
        const context = { ...modelProbe({ sessionId: 'one', configOptions: [] }, { opened }), now: () => at };

        expect((await copilot.models!(context)).state).toBe('unavailable');
        expect((await copilot.models!(context)).state).toBe('unavailable');
        expect(opens(opened)).toBe(1);

        // Another Copilot home is another account.
        const elsewhere = { ...context, env: { ...context.env, COPILOT_HOME: join(dir, 'other') } };
        await copilot.models!(elsewhere);
        expect(opens(opened)).toBe(2);

        at += 10 * 60_000 + 1;
        await copilot.models!(context);
        expect(opens(opened)).toBe(3);
    });

    test('does not keep a list that was found: the catalog does, and a changed account is read again', async () => {
        const dir = tempDir('copilot-models-log');
        const opened = join(dir, 'opened');
        const context = modelProbe(modelOption('a', [{ value: 'a', name: 'A' }]), { opened });

        expect((await copilot.models!(context)).state).toBe('ok');
        expect((await copilot.models!(context)).state).toBe('ok');
        expect(opens(opened)).toBe(2);
    });

    test('says that Copilot is not signed in, and what the program said otherwise', async () => {
        expect(
            await copilot.models!(modelProbe({}, { error: { code: -32000, message: 'Authentication required' } }))
        ).toEqual({ state: 'error', models: [], detail: 'Copilot is not signed in: run copilot login' });
        expect(await copilot.models!(modelProbe({}, { error: { code: -32603, message: 'Internal error' } }))).toEqual({
            state: 'error',
            models: [],
            detail: 'Copilot refused to open a session: Internal error',
        });
    });

    test('reports a failed program without inventing models', async () => {
        const context = modelProbe({});
        expect(await copilot.models!({ ...context, program: '/no/such/copilot' })).toMatchObject({
            state: 'error',
            models: [],
        });
    });
});
