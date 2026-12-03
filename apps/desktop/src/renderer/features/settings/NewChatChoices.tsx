import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { LAST_USED } from '@clowdy/protocol';

import { useAgents } from '../../stores';
import { providerAgents } from './providers/providerView';

import type { ChatMode } from '@clowdy/protocol';
import type { ReactNode } from 'react';

/** The key of "Default", a project's first choice: it follows the app's own (Settings > Chat) and saves nothing. Like `LAST_USED`, never an agent's id. */
export const FOLLOW_APP = '~default';

const MODES: ReadonlyArray<{ id: ChatMode; label: string }> = [
    { id: 'autopilot', label: 'On' },
    { id: 'default', label: 'Off' },
];

export interface NewChatChoicesProps {
    /** What is chosen: an agent's id, `LAST_USED`, or `FOLLOW_APP` where it is offered. */
    engine: string;
    /** A mode, `LAST_USED`, or `FOLLOW_APP` where it is offered. */
    mode: string;
    onEngineChange: (next: string) => void;
    onModeChange: (next: string) => void;
    /** A project's choices: Default comes first and follows the app's. */
    followsApp?: boolean;
    children?: ReactNode;
}

/**
 * The New chats section, the same on Settings > Chat (the app's choice) and on a project's page (its own, or Default): the agent a new chat starts
 * with and whether Autopilot is on. "Last used" starts it where the last chat left off on this computer; a chat can still choose for itself.
 */
export function NewChatChoices({
    engine,
    mode,
    onEngineChange,
    onModeChange,
    followsApp = false,
    children,
}: NewChatChoicesProps) {
    const { agents } = useAgents();
    const providers = providerAgents(agents);
    // An agent that is gone still shows, so what is saved is never hidden.
    const unlisted =
        engine !== FOLLOW_APP && engine !== LAST_USED && !providers.some(agent => agent.id === engine)
            ? engine
            : undefined;
    const agentChoices = [
        ...(followsApp ? [{ id: FOLLOW_APP, label: 'Default', disabled: false }] : []),
        { id: LAST_USED, label: 'Last used', disabled: false },
        ...providers.map(agent => ({
            id: agent.id,
            label: agent.name,
            disabled: agent.status !== 'ready' && agent.id !== engine,
        })),
        ...(unlisted ? [{ id: unlisted, label: unlisted, disabled: false }] : []),
    ];
    const modeChoices = [
        ...(followsApp ? [{ id: FOLLOW_APP, label: 'Default' }] : []),
        { id: LAST_USED, label: 'Last used' },
        ...MODES,
    ];
    const defaultHint = followsApp ? 'Default follows Settings > Chat, ' : '';

    return (
        <SettingsLayout.Section title="New chats">
            <SettingsLayout.Card divided>
                <SettingsLayout.Row
                    title="Agent"
                    description={`The agent a new chat starts with. ${defaultHint}Last used keeps the one you picked in your previous chat.`}
                >
                    <Select
                        aria-label="Agent"
                        size="sm"
                        items={agentChoices}
                        selectedKey={engine}
                        onSelectionChange={(key: unknown) => {
                            if (typeof key === 'string' && key !== engine) onEngineChange(key);
                        }}
                    >
                        {choice => <ListBoxItem id={choice.id} text={choice.label} isDisabled={choice.disabled} />}
                    </Select>
                </SettingsLayout.Row>

                <SettingsLayout.Row
                    title="Autopilot"
                    description={`Whether a new chat decides on its own. ${defaultHint}Last used keeps the choice of your previous chat.`}
                >
                    <Select
                        aria-label="Autopilot"
                        size="sm"
                        items={modeChoices}
                        selectedKey={mode}
                        onSelectionChange={(key: unknown) => {
                            if (typeof key === 'string' && key !== mode) onModeChange(key);
                        }}
                    >
                        {choice => <ListBoxItem id={choice.id} text={choice.label} />}
                    </Select>
                </SettingsLayout.Row>
                {children}
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
}

/** The mode a choice names, or nothing for "Last used" and "Default". */
export function modeOf(key: string): ChatMode | undefined {
    return MODES.find(choice => choice.id === key)?.id;
}
