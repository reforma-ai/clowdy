import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { formatList } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { EditSquare, Shield, ShieldCheck, Unlock } from '@clowdy/icons/14';
import { GLOBAL_PERMISSION_PRESETS, PERMISSION_PRESET_NAMES } from '@clowdy/protocol';
import { useState } from 'react';

import { displayError, i18nDaemon } from '../../../shared/i18nDaemon';
import { useRootStore } from '../../../stores';
import { daemonCommand, daemonRefreshAgents, useTargetTransport } from '../../../stores/daemonScope';
import styles from './ProviderSettings.module.css';

import type { AgentInfo, GlobalPermissionPresetId } from '@clowdy/protocol';

/** What each choice does to every agent, in one place: provider capabilities may differ. */
const DESCRIPTIONS: Record<GlobalPermissionPresetId, () => string> = {
    ask: m.desktop_settings_permission_ask_desc,
    'accept-edits': m.desktop_settings_permission_edits_desc,
    auto: m.desktop_settings_permission_auto_desc,
    full: m.desktop_settings_permission_full_desc,
};

function permissionName(id: GlobalPermissionPresetId): string {
    if (id === 'ask') return m.desktop_settings_permission_ask();
    return i18nDaemon(PERMISSION_PRESET_NAMES[id], { key: `daemon_permission_${id.replaceAll('-', '_')}` });
}

const ICONS = {
    ask: Shield,
    'accept-edits': EditSquare,
    auto: ShieldCheck,
    full: Unlock,
} satisfies Record<GlobalPermissionPresetId, typeof EditSquare>;

const CHOICES = GLOBAL_PERMISSION_PRESETS.filter(id => id !== 'ask').map(id => ({
    id,
    get name() {
        return permissionName(id);
    },
    get description() {
        return DESCRIPTIONS[id]();
    },
}));

/**
 * What every agent may do without asking you (`agents.setPermission`). Previously saved provider overrides remain in effect. The daemon
 * says what the choice comes to for each agent (`AgentInfo.permissions`): the line under the row names the effective fallback for each provider.
 */
export function PermissionsRow({ agents, isDisabled }: { agents: readonly AgentInfo[]; isDisabled?: boolean }) {
    const root = useRootStore();
    const transport = useTargetTransport();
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
                      name: permissionName('ask'),
                      description: DESCRIPTIONS.ask(),
                  },
                  ...CHOICES,
              ]
            : CHOICES;

    const overrides = agents
        .filter(agent => agent.enabled && agent.permissions?.value !== undefined)
        .map(agent => agent.name);

    async function choose(preset: GlobalPermissionPresetId) {
        setSaving(true);

        const result = await daemonCommand(root, transport, { type: 'agents.setPermission', preset });

        if (result.ok) await daemonRefreshAgents(root, transport);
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
                                {m.desktop_settings_permission_fallback({
                                    count: names.length,
                                    agents: formatList(names),
                                    preset: permissionName(preset),
                                })}
                            </Text>
                        ))}
                        {overrides.length > 0 && (
                            <Text as="p" variant="sm" color="secondary">
                                {m.desktop_settings_permission_overrides({ agents: formatList(overrides) })}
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
