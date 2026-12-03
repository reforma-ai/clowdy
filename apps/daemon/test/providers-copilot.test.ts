import { describe, expect, test } from 'bun:test';

import { applyChoices } from '../src/engine/acp/conversation';
import { PROVIDERS } from '../src/providers/builtin';
import { copilot } from '../src/providers/copilot';
import { clientPermissions } from '../src/providers/permissions';
import { collect, rig, textOf } from './acp-helpers';

import type { ConfigChange, SelectOption } from '../src/engine/acp/conversation';

const AGENT = 'https://agentclientprotocol.com/protocol/session-modes#agent';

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
        // A session leaves a folder in the Copilot home, so whether somebody is signed in is read in a home of its own that is removed (`providers/copilot.ts`); the models are not read at all.
        expect(copilot.read).toBeDefined();
        expect(copilot.models).toBeUndefined();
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
});
