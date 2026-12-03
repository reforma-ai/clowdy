import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { chatTitleAgent } from '@clowdy/protocol';
import { useState } from 'react';

import { useRootStore } from '../../../stores';

import type { AgentInfo } from '@clowdy/protocol';

/** The choice that sends nothing anywhere: the chat's name stays the first words of its first message. */
const FIRST_WORDS = '$first-words';

/** Why the chosen provider cannot write a title now, in the words of a line under the row; `undefined` when it can. */
function problemOf(agent: AgentInfo): string | undefined {
    if (!agent.enabled) return `${agent.name} is switched off`;
    if (agent.status !== 'ready') return `${agent.name} is not installed`;
    if (agent.signIn?.status !== 'signed-in') return `${agent.name} is not signed in`;

    return undefined;
}

/**
 * Who names the chats whose own agent gives no title (`agents.setChatTitleProvider`): the first words of the message, or one provider that can write a short title. The daemon
 * saves the choice and says which providers can write one (`AgentInfo.chatTitles`); a title an agent gives by itself is used when it comes.
 */
export function ChatTitlesRow({ agents, isDisabled }: { agents: readonly AgentInfo[]; isDisabled?: boolean }) {
    const root = useRootStore();
    const [saving, setSaving] = useState(false);
    const selected = chatTitleAgent(agents);
    const options = [
        { id: FIRST_WORDS, label: 'First words of the message', provider: null },
        ...agents
            .filter(agent => agent.chatTitles)
            .map(agent => ({ id: agent.id, label: agent.name, provider: agent.id })),
    ];
    const problem = selected && problemOf(selected);
    // OpenCode, Pi and Hermes write with the model the person set up in them: where the message goes is theirs to know, so it is not said to stay here.
    const ownModel = selected?.chatTitles?.ownModel === true;
    // What a title costs, when the agent bills it (Copilot counts each as a premium request).
    const cost = selected?.textNote;

    async function choose(provider: string | null) {
        setSaving(true);

        const result = await root.command({ type: 'agents.setChatTitleProvider', provider });

        if (result.ok) await root.refreshAgents();
        else toast.error({ message: result.error.message });

        setSaving(false);
    }

    return (
        <SettingsLayout.Section title="Chat titles">
            <SettingsLayout.Card>
                <SettingsLayout.Row
                    title="Title provider"
                    description="The first message of a chat that its agent does not name itself is sent to this provider to write a short title"
                    footer={
                        (problem || ownModel || cost) && (
                            <>
                                {problem && (
                                    <Text variant="sm" color="secondary">
                                        {problem}, so these chats keep the first words of the message
                                    </Text>
                                )}
                                {ownModel && (
                                    <Text variant="sm" color="secondary">
                                        {selected?.name} sends the message to the model you set up in it, which keeps it
                                        on this machine only if that model runs here
                                    </Text>
                                )}
                                {cost && (
                                    <Text variant="sm" color="secondary">
                                        {cost}
                                    </Text>
                                )}
                            </>
                        )
                    }
                >
                    <Select
                        aria-busy={saving || undefined}
                        size="sm"
                        isDisabled={saving || isDisabled}
                        items={options}
                        selectedKey={selected?.id ?? FIRST_WORDS}
                        onSelectionChange={(key: unknown) => {
                            const choice = options.find(option => option.id === key);

                            if (choice) void choose(choice.provider);
                        }}
                    >
                        {option => <ListBoxItem id={option.id} text={option.label} />}
                    </Select>
                </SettingsLayout.Row>
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
}
