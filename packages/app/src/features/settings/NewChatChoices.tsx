import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import * as m from '@clowdy/i18n/messages';
import { Autopilot, Robot } from '@clowdy/icons/14';
import { LAST_USED } from '@clowdy/protocol';

import { useRootStore } from '../../stores';
import { daemonAgentsState } from '../../stores/daemonScope';
import { AUTOMATIC_AGENT } from '../chats/newChatDefaults';
import { isUsableProvider, providerAgents } from './providers/providerView';
import { selectedSettingsTransport } from './SettingsDaemonScope';

import type { AutopilotLevel } from '@clowdy/protocol';

const LEVELS: ReadonlyArray<{ id: AutopilotLevel; label: () => string }> = [
    { id: 'off', label: () => m.desktop_autopilot_manual() },
    { id: 'safe', label: () => m.desktop_autopilot_safe() },
    { id: 'full', label: () => m.desktop_autopilot_full() },
];

export interface NewChatChoicesProps {
    /** What is chosen: Automatic, Last used, or a fixed agent. */
    engine: string;
    /** An Autopilot level (`off`, `safe`, `full`), legacy `ChatMode`, or `LAST_USED`. */
    mode: string;
    onEngineChange: (next: string) => void;
    onModeChange: (next: string) => void;
}

/** The starting agent and Autopilot preset in Settings > Chat. */
export function NewChatChoices({ engine, mode, onEngineChange, onModeChange }: NewChatChoicesProps) {
    const root = useRootStore();
    const transport = selectedSettingsTransport(root);
    const providers = providerAgents(transport ? daemonAgentsState(root, transport).agents : []);
    const agentChoices = [
        { id: AUTOMATIC_AGENT, label: m.desktop_new_chat_agent_automatic() },
        { id: LAST_USED, label: m.desktop_last_used() },
        ...providers.filter(isUsableProvider).map(agent => ({ id: agent.id, label: agent.name })),
    ];
    const selected = agentChoices.some(choice => choice.id === engine);
    const unavailableName = providers.find(agent => agent.id === engine)?.name ?? engine;
    // Until the device answers, nothing is known of what it lacks.
    const missing = transport ? m.desktop_name_unavailable({ name: unavailableName }) : unavailableName;
    const selectedMode = mode === 'autopilot' ? 'safe' : mode === 'default' ? 'off' : mode;
    const modeChoices = [
        { id: LAST_USED, label: m.desktop_last_used() },
        ...LEVELS.map(choice => ({
            id: choice.id,
            label: choice.label(),
        })),
    ];

    return (
        <SettingsLayout.Section title={m.desktop_settings_extra_new_chats()} searchId="chat.new-chats">
            <SettingsLayout.Card divided>
                <SettingsLayout.Row
                    searchId="chat.default-agent"
                    icon={<Robot size={16} />}
                    title={m.desktop_settings_extra_agent()}
                    description={m.desktop_new_chat_agent_description()}
                >
                    <Select
                        aria-label={m.desktop_settings_extra_agent()}
                        size="sm"
                        items={agentChoices}
                        selectedKey={selected ? engine : null}
                        placeholder={selected ? undefined : missing}
                        onSelectionChange={(key: unknown) => {
                            if (typeof key === 'string' && key !== engine) onEngineChange(key);
                        }}
                    >
                        {choice => <ListBoxItem id={choice.id} text={choice.label} />}
                    </Select>
                </SettingsLayout.Row>

                <SettingsLayout.Row
                    searchId="chat.default-mode"
                    icon={<Autopilot size={16} />}
                    title={m.desktop_conversation_autopilot()}
                    description={m.desktop_settings_extra_whether_a_new_chat_decides_on_its_own_last_used_keeps_the_choice_of_your_previous_chat()}
                >
                    <Select
                        aria-label={m.desktop_conversation_autopilot()}
                        size="sm"
                        items={modeChoices}
                        selectedKey={selectedMode}
                        onSelectionChange={(key: unknown) => {
                            if (typeof key === 'string' && key !== selectedMode) onModeChange(key);
                        }}
                    >
                        {choice => <ListBoxItem id={choice.id} text={choice.label} />}
                    </Select>
                </SettingsLayout.Row>
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
}

/** The Autopilot level a choice names, or nothing for "Last used". */
export function autopilotLevelOf(key: string): AutopilotLevel | undefined {
    if (key === 'autopilot') return 'safe';
    if (key === 'default') return 'off';
    return LEVELS.find(choice => choice.id === key)?.id;
}
