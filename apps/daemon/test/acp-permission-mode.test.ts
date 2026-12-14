import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { ToolBridge } from '../src/engine/acp/bridge';
import { applyChoices } from '../src/engine/acp/conversation';
import { AcpEngine } from '../src/engine/acp/engine';
import { AgentRegistry } from '../src/engine/acp/registry';
import { claude } from '../src/providers/claude';
import { hermes } from '../src/providers/hermes';
import { collect, FAKE_AGENT, FAKE_AGENT_V2, PROTOCOLS, quietDiscovery, rig, textOf } from './acp-helpers';
import { testSpec } from './helpers';

import type { ConfigChange, SelectOption } from '../src/engine/acp/conversation';
import type { ResolvedAgent } from '../src/engine/acp/registry';
import type { ApprovalRequest } from '../src/engine/types';
import type { Provider } from '../src/providers/types';
import type { Rig } from './acp-helpers';

const MODES = ['default', 'acceptEdits', 'auto', 'bypassPermissions'];

describe('Hermes edit permissions', () => {
    test('sets the requested edit policy and refuses a missing one before prompting', async () => {
        for (const preset of ['ask', 'accept-edits', 'resume', 'full', 'missing'] as const) {
            const candidate = rig({
                protocol: 'v1',
                agentEnv: preset === 'missing' ? {} : { FAKE_ACP_HERMES_MODES: '1' },
            });
            try {
                const resolve = candidate.registry.resolve.bind(candidate.registry);
                candidate.registry.resolve = async id => {
                    const found = await resolve(id);
                    if (!found.ok) return found;
                    const selected = preset === 'missing' ? 'ask' : preset === 'resume' ? 'accept-edits' : preset;
                    return {
                        ok: true,
                        agent: {
                            ...found.agent,
                            permission: { preset: selected, ...hermes.permissions!.apply(selected) },
                        },
                    };
                };
                const { session } = candidate.start(
                    'choice',
                    preset === 'resume' ? { resumeSessionId: 'earlier-7' } : {}
                );
                const events = await collect(session);
                await session.close();
                if (preset === 'missing') {
                    expect(events.at(-1)).toMatchObject({ type: 'error' });
                } else {
                    expect(JSON.parse(textOf(events))).toMatchObject(
                        preset === 'full'
                            ? { sets: 0 }
                            : { sets: 1, mode: preset === 'ask' ? 'ask' : 'workspace_session' }
                    );
                }
            } finally {
                candidate.stop();
            }
        }
    });
});

describe('legacy ACP model selection', () => {
    test('selects an advertised model on new and resumed sessions and rejects missing or refused models', async () => {
        for (const scenario of ['new', 'resume', 'load', 'missing', 'refused', 'unchanged'] as const) {
            const candidate = rig({
                protocol: 'v1',
                agentEnv: {
                    FAKE_ACP_LEGACY_MODELS: '1',
                    ...(scenario === 'refused' && { FAKE_ACP_REFUSE_MODEL: '1' }),
                    ...(scenario === 'load' && { FAKE_ACP_RESUME: 'load' }),
                },
            });
            try {
                const { session } = candidate.start('choice', {
                    model: scenario === 'missing' ? 'retired' : scenario === 'unchanged' ? 'fast' : 'smart',
                    strictModel: true,
                    ...((scenario === 'resume' || scenario === 'load') && { resumeSessionId: 'earlier-7' }),
                });
                const events = await collect(session);
                await session.close();
                if (scenario === 'missing' || scenario === 'refused') {
                    expect(events.at(-1)).toMatchObject({ type: 'error' });
                } else {
                    expect(JSON.parse(textOf(events))).toMatchObject(
                        scenario === 'unchanged' ? { model: 'fast', sets: 0 } : { model: 'smart', sets: 1 }
                    );
                }
            } finally {
                candidate.stop();
            }
        }
    });
});

describe('legacy ACP permission modes', () => {
    test('applies the provider permission to new and resumed sessions and surfaces refusal', async () => {
        for (const scenario of ['new', 'resume', 'refused', 'generic'] as const) {
            const candidate = rig({
                protocol: 'v1',
                agentEnv: {
                    FAKE_ACP_LEGACY_MODES: '1',
                    ...(scenario === 'refused' && { FAKE_ACP_REFUSE_MODE: '1' }),
                },
            });
            try {
                const resolve = candidate.registry.resolve.bind(candidate.registry);
                candidate.registry.resolve = async id => {
                    const found = await resolve(id);
                    if (!found.ok) return found;
                    const permission =
                        scenario === 'generic'
                            ? { preset: 'ask' as const, answer: 'ask' as const }
                            : {
                                  preset: 'accept-edits' as const,
                                  mode: 'autoEdit',
                                  strictMode: true,
                                  answer: 'ask' as const,
                              };
                    return { ok: true, agent: { ...found.agent, permission } };
                };
                const { session } = candidate.start(
                    'choice',
                    scenario === 'resume' ? { resumeSessionId: 'earlier-7' } : {}
                );
                const events = await collect(session);
                await session.close();
                if (scenario === 'refused') {
                    expect(events.at(-1)).toMatchObject({ type: 'error' });
                } else {
                    expect(JSON.parse(textOf(events))).toMatchObject(
                        scenario === 'generic' ? { sets: 0 } : { sets: 1, mode: 'autoEdit' }
                    );
                }
            } finally {
                candidate.stop();
            }
        }
    });
});

/** The options a Claude-like agent opens a session with. */
const options = (mode = 'default'): SelectOption[] => [
    {
        id: 'model',
        category: 'model',
        currentValue: 'fast',
        choices: [
            { value: 'fast', name: 'Fast' },
            { value: 'smart', name: 'Smart' },
        ],
    },
    {
        id: 'effort',
        category: 'thought_level',
        currentValue: 'high',
        choices: ['low', 'high', 'max'].map(value => ({ value, name: value })),
    },
    { id: 'mode', category: 'mode', currentValue: mode, choices: MODES.map(value => ({ value, name: value })) },
];

/** Runs `applyChoices` on `opened` and says what it sent, in order. */
async function sent(
    opened: SelectOption[],
    choices: { model?: string; effort?: string; mode?: string; fast?: boolean }
): Promise<ConfigChange[]> {
    const changes: ConfigChange[] = [];

    await applyChoices({
        agent: 'Test agent',
        options: opened,
        ...choices,
        set: async change => {
            changes.push(change);

            return undefined;
        },
    });

    return changes;
}

describe('fast mode', () => {
    test.each([
        ['fast-mode', 'off', 'on'],
        ['fast', 'off', 'on'],
        ['fast', 'false', 'true'],
    ])('selects and clears the provider speed option %s (%s/%s)', async (id, off, on) => {
        const speed = {
            id,
            category: 'speed',
            currentValue: off,
            choices: [off, on].map(value => ({ value, name: value })),
        };
        expect(await sent([speed], { fast: true })).toEqual([{ configId: id, value: on, unchanged: false }]);
        expect(await sent([{ ...speed, currentValue: on }], { fast: false })).toEqual([
            { configId: id, value: off, unchanged: false },
        ]);
    });

    test('refuses fast mode when the selected model offers no speed control', async () => {
        await expect(sent(options(), { fast: true })).rejects.toThrow('fast mode');
    });
});

describe('strict model selection', () => {
    test('a modern model selector takes precedence over a legacy model list', async () => {
        let legacyCalls = 0;
        await expect(
            applyChoices({
                agent: 'Test agent',
                options: options(),
                model: 'retired',
                strictModel: true,
                set: async () => undefined,
                setLegacyModel: async () => {
                    legacyCalls++;
                    return true;
                },
            })
        ).rejects.toThrow('retired');
        expect(legacyCalls).toBe(0);
    });

    test('refuses an acknowledged model change when the agent reports a different selection', async () => {
        await expect(
            applyChoices({
                agent: 'Test agent',
                options: options(),
                model: 'smart',
                strictModel: true,
                set: async () => options(),
            })
        ).rejects.toThrow('smart');
    });

    test('refuses a configured model the agent does not offer', async () => {
        await expect(
            applyChoices({
                agent: 'Test agent',
                options: options(),
                model: 'retired',
                strictModel: true,
                set: async () => undefined,
            })
        ).rejects.toThrow('retired');
    });
});

test('a required permission mode uses the options returned after changing model, or refuses to start', async () => {
    const changes: string[] = [];
    const initial = options().filter(option => option.category !== 'mode');
    await applyChoices({
        agent: 'Test agent',
        options: initial,
        model: 'smart',
        mode: 'auto',
        strictMode: true,
        set: async change => {
            changes.push(change.value);
            return options(change.configId === 'mode' ? change.value : 'default');
        },
        setLegacyMode: async () => {
            throw new Error('legacy mode must not be used');
        },
    });
    expect(changes).toEqual(['smart', 'auto']);
    await expect(
        applyChoices({
            agent: 'Test agent',
            options: initial,
            mode: 'autoEdit',
            strictMode: true,
            set: async () => undefined,
            setLegacyMode: async () => false,
        })
    ).rejects.toThrow('autoEdit');
    await expect(
        applyChoices({
            agent: 'Test agent',
            options: options(),
            mode: 'auto',
            strictMode: true,
            set: async () => options(),
        })
    ).rejects.toThrow('auto');
});

describe.each(PROTOCOLS)('strict model through ACP %s', protocol => {
    test('reports an unavailable configured model as an error', async () => {
        const candidate = rig({ protocol });
        try {
            const { session } = candidate.start('choice', { model: 'retired', strictModel: true });
            const events = await collect(session);
            await session.close();
            expect(events.at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('retired') });
        } finally {
            candidate.stop();
        }
    });
});

describe('the permission mode of a preset', () => {
    test("is set on the agent's mode option, after the model and the reasoning level", async () => {
        const changes = await sent(options(), { model: 'smart', effort: 'max', mode: 'auto' });

        expect(changes.map(change => [change.configId, change.value])).toEqual([
            ['model', 'smart'],
            ['effort', 'max'],
            ['mode', 'auto'],
        ]);
    });

    test('is set alone, and found by the value the agent uses for it', async () => {
        expect(await sent(options(), { mode: 'bypassPermissions' })).toEqual([
            { configId: 'mode', value: 'bypassPermissions', unchanged: false },
        ]);
    });

    test('is not sent again when the agent is on it already', async () => {
        expect(await sent(options('acceptEdits'), { mode: 'acceptEdits' })).toEqual([]);
    });

    test('is left to the agent, with a note in the log, when the agent does not offer it', async () => {
        const warn = spyOn(console, 'warn').mockImplementation(() => undefined);

        try {
            expect(await sent(options(), { mode: 'plan-ish' })).toEqual([]);
            expect(warn).toHaveBeenCalledWith(
                expect.stringContaining('Test agent offers no permission mode called "plan-ish"')
            );

            // An agent with no mode option at all (Cursor has none that is a permission) is treated the same.
            expect(
                await sent(
                    options().filter(option => option.id !== 'mode'),
                    { mode: 'auto' }
                )
            ).toEqual([]);
            expect(warn).toHaveBeenCalledTimes(2);
        } finally {
            warn.mockRestore();
        }
    });

    test('is not touched when the preset names none', async () => {
        expect(await sent(options(), { model: 'fast' })).toEqual([]);
    });
});

describe.each(PROTOCOLS)('the permission mode through a session over %s', protocol => {
    let current: Rig | undefined;

    afterEach(() => {
        current?.stop();
        current = undefined;
    });

    /** Starts the fake agent as a registry would resolve it for `permission` (undefined: an agent a test builds with no preset at all), and reads what the session ended up on. */
    async function chosen(
        permission: ResolvedAgent['permission'],
        start: Parameters<Rig['start']>[1] = {}
    ): Promise<{ model: string; effort: string; sets: number; mode?: string }> {
        current = rig({ protocol, agentEnv: { FAKE_ACP_MODES: '1' } });

        const resolve = current.registry.resolve.bind(current.registry);

        current.registry.resolve = async id => {
            const found = await resolve(id);

            return found.ok ? { ok: true, agent: { ...found.agent, permission } } : found;
        };

        const { session } = current.start('choice', start);
        const events = await collect(session);

        await session.close();

        return JSON.parse(textOf(events));
    }

    test('reaches the agent as its mode', async () => {
        expect(await chosen({ preset: 'accept-edits', mode: 'acceptEdits', answer: 'ask' })).toMatchObject({
            mode: 'acceptEdits',
            sets: 1,
        });
    });

    test('is sent again on a session that resumes, since each turn is a new agent process', async () => {
        expect(
            await chosen({ preset: 'auto', mode: 'auto', answer: 'ask' }, { resumeSessionId: 'earlier-7' })
        ).toMatchObject({ mode: 'auto', sets: 1 });
    });

    test('is not sent for a preset that sets none', async () => {
        expect(await chosen({ preset: 'ask', answer: 'ask' })).toEqual({ model: 'fast', effort: 'high', sets: 0 });
    });
});

describe.each(PROTOCOLS)('an agent the person has chosen no preset for, through a session over %s', protocol => {
    let bridge: ToolBridge | undefined;

    afterEach(() => {
        bridge?.stop();
        bridge = undefined;
    });

    /** The real provider's `permissions` (or none) on the fake agent, which offers the modes of Claude's adapter; the registry resolves it as it does for a run. */
    function agentOn(provider: Pick<Provider, 'permissions'>): {
        registry: AgentRegistry;
        run: (prompt: string) => Promise<{ text: string; asked: ApprovalRequest[] }>;
    } {
        const registry = new AgentRegistry({
            discovery: quietDiscovery(),
            providers: [
                {
                    ...provider,
                    spec: {
                        ...testSpec('stub').spec,
                        launch: { kind: 'binary', args: [protocol === 'v2' ? FAKE_AGENT_V2 : FAKE_AGENT] },
                        env: { FAKE_ACP_MODES: '1' },
                        protocol,
                    },
                },
            ],
        });

        registry.update('stub', { path: process.execPath });
        bridge = new ToolBridge();

        const engine = new AcpEngine('stub', { registry, bridge, env: process.env, backgroundHandoffMs: 400 });

        return {
            registry,
            async run(prompt) {
                const asked: ApprovalRequest[] = [];
                const { signal } = new AbortController();
                const session = engine.start({
                    cwd: process.cwd(),
                    prompt,
                    tools: [],
                    signal,
                    approve: async request => {
                        asked.push(request);

                        return 'allow_once';
                    },
                });
                const events = await collect(session);

                await session.close();

                return { text: textOf(events), asked };
            },
        };
    }

    /** The agent's `choice` line (a JSON object) and what its permission request was answered with. */
    const read = (text: string) => {
        const end = text.indexOf('}') + 1;

        return { choice: JSON.parse(text.slice(0, end)) as Record<string, unknown>, answer: text.slice(end) };
    };

    const REQUEST = 'choice\nperm execute {"title":"Run ls","rawInput":{"command":"ls"}}';

    test('Claude Code starts on Full access: its mode is bypass, every request is allowed, and nobody is asked', async () => {
        const { run } = agentOn({ permissions: claude.permissions });
        const { text, asked } = await run(REQUEST);

        expect(read(text)).toEqual({
            choice: { model: 'fast', effort: 'high', sets: 1, mode: 'bypassPermissions' },
            answer: 'permission: once',
        });
        expect(asked).toEqual([]);
    });

    test('Claude Code follows the global choice: Smart approval sets its mode and has its requests put to the person', async () => {
        const auto = agentOn({ permissions: claude.permissions });

        auto.registry.setGlobalPermission('auto');

        const { text, asked } = await auto.run(REQUEST);

        expect(read(text)).toEqual({
            choice: { model: 'fast', effort: 'high', sets: 1, mode: 'auto' },
            answer: 'permission: once',
        });
        expect(asked).toHaveLength(1);
    });

    test("an agent whose provider declares none starts on the client's Full access: no mode, every request allowed, nobody asked", async () => {
        const { run } = agentOn({});
        const { text, asked } = await run(REQUEST);

        expect(read(text)).toEqual({ choice: { model: 'fast', effort: 'high', sets: 0 }, answer: 'permission: once' });
        expect(asked).toEqual([]);
    });

    test("the person's choice for the agent wins over the global one", async () => {
        const full = agentOn({ permissions: claude.permissions });

        full.registry.setGlobalPermission('auto');
        full.registry.update('stub', { permission: 'full' });

        const { text, asked } = await full.run(REQUEST);

        expect(read(text)).toEqual({
            choice: { model: 'fast', effort: 'high', sets: 1, mode: 'bypassPermissions' },
            answer: 'permission: once',
        });
        expect(asked).toEqual([]);
    });

    test('safe permissionOverride selects auto when supported and full when auto is unsupported', async () => {
        const withAuto = agentOn({ permissions: claude.permissions });
        const resolvedAuto = await withAuto.registry.resolve('stub', 'safe');
        expect(resolvedAuto.ok && resolvedAuto.agent.permission).toMatchObject({ preset: 'auto', mode: 'auto' });

        const resolvedFull = await withAuto.registry.resolve('stub', 'full');
        expect(resolvedFull.ok && resolvedFull.agent.permission).toMatchObject({
            preset: 'full',
            mode: 'bypassPermissions',
            answer: 'allow',
        });

        const withoutAuto = agentOn({});
        const fallback = await withoutAuto.registry.resolve('stub', 'safe');
        expect(fallback.ok && fallback.agent.permission).toMatchObject({ preset: 'full', answer: 'allow' });
    });
});
