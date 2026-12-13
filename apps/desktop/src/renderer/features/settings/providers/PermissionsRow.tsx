import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { EditSquare, Shield, ShieldCheck, Unlock } from '@clowdy/icons/14';
import { GLOBAL_PERMISSION_PRESETS, PERMISSION_PRESET_NAMES } from '@clowdy/protocol';
import { useState } from 'react';

import { displayError } from '../../../shared/i18nDaemon';
import { useRootStore } from '../../../stores';
import styles from './ProviderSettings.module.css';

import type { AgentInfo, GlobalPermissionPresetId } from '@clowdy/protocol';

/** What each choice does to every agent, in one place: provider capabilities may differ. */
const DESCRIPTIONS: Record<GlobalPermissionPresetId, string> = {
    ask: 'Previously saved mode: every request is put to you',
    'accept-edits': 'Automatically allow supported edits. Other actions may require approval.',
    auto: 'Automatically allow routine actions. Ask for approval on risky ones.',
    full: 'Automatically allow all actions without asking for your approval',
};

const ICONS = {
    ask: Shield,
    'accept-edits': EditSquare,
    auto: ShieldCheck,
    full: Unlock,
} satisfies Record<GlobalPermissionPresetId, typeof EditSquare>;

const CHOICES = GLOBAL_PERMISSION_PRESETS.filter(id => id !== 'ask').map(id => ({
    id,
    name: PERMISSION_PRESET_NAMES[id],
    description: DESCRIPTIONS[id],
}));

/** "A", "A and B", "A, B and C". */
const listOf = (names: string[]) =>
    names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

/**
 * What every agent may do without asking you (`agents.setPermission`). Previously saved provider overrides remain in effect. The daemon
 * says what the choice comes to for each agent (`AgentInfo.permissions`): the line under the row names the effective fallback for each provider.
 */
export function PermissionsRow({ agents, isDisabled }: { agents: readonly AgentInfo[]; isDisabled?: boolean }) {
    const root = useRootStore();
    const [saving, setSaving] = useState(false);
    // The daemon sends the same `global` on every agent, so the first that has permissions says it.
    const selected = agents.find(agent => agent.permissions)?.permissions?.global;
    // Report the actual fallback for agents that cannot follow the selected preset.
    const fallbacks =
        selected && selected !== 'full'
            ? agents.filter(
                  agent =>
                      agent.enabled &&
                      agent.permissions &&
                      agent.permissions.value === undefined &&
                      agent.permissions.effective !== selected
              )
            : [];
    const fallbackGroups = GLOBAL_PERMISSION_PRESETS.map(preset => ({
        preset,
        names: fallbacks.filter(agent => agent.permissions?.effective === preset).map(agent => agent.name),
    })).filter(group => group.names.length > 0);
    const choices =
        selected === 'ask'
            ? [
                  {
                      id: 'ask' as GlobalPermissionPresetId,
                      name: PERMISSION_PRESET_NAMES.ask,
                      description: DESCRIPTIONS.ask,
                  },
                  ...CHOICES,
              ]
            : CHOICES;

    const overrides = agents
        .filter(agent => agent.enabled && agent.permissions?.value !== undefined)
        .map(agent => agent.name);

    async function choose(preset: GlobalPermissionPresetId) {
        setSaving(true);

        const result = await root.command({ type: 'agents.setPermission', preset });

        if (result.ok) await root.refreshAgents();
        else toast.error({ message: displayError(result.error) });

        setSaving(false);
    }

    return (
        <SettingsLayout.Row
            title={m.desktop_settings_copy_agent_permissions()}
            description={m.desktop_settings_extra_what_agents_may_do_without_asking_you()}
            footer={
                (fallbackGroups.length > 0 || overrides.length > 0) && (
                    <>
                        {fallbackGroups.map(({ preset, names }) => (
                            <Text key={preset} as="p" variant="sm" color="secondary">
                                Not available in {listOf(names)}, which {names.length === 1 ? 'runs' : 'run'} on{' '}
                                {PERMISSION_PRESET_NAMES[preset]}
                            </Text>
                        ))}
                        {overrides.length > 0 && (
                            <Text as="p" variant="sm" color="secondary">
                                Saved provider permissions still apply to {listOf(overrides)}
                            </Text>
                        )}
                    </>
                )
            }
        >
            <Select
                aria-label={m.desktop_settings_copy_agent_permissions()}
                aria-busy={saving || undefined}
                size="sm"
                isDisabled={saving || isDisabled || selected === undefined}
                items={choices}
                selectedKey={selected}
                valueDisplay="text"
                popoverClassName={styles.permissionMenu}
                onSelectionChange={(key: unknown) => {
                    const choice = CHOICES.find(option => option.id === key);

                    if (choice && choice.id !== selected) void choose(choice.id);
                }}
            >
                {choice => {
                    const Icon = ICONS[choice.id];
                    return (
                        <ListBoxItem id={choice.id} text={choice.name} icon={<Icon aria-hidden />} stacked>
                            <Text slot="label" weight="medium">
                                {choice.name}
                            </Text>
                            <Text slot="description" className={styles.permissionDescription}>
                                {choice.description}
                            </Text>
                        </ListBoxItem>
                    );
                }}
            </Select>
        </SettingsLayout.Row>
    );
}
