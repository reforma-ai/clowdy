import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { TextTitle } from '@clowdy/icons/14';
import { chatTitleAgent } from '@clowdy/protocol';
import { useState } from 'react';

import { displayError, i18nDaemon } from '../../../shared/i18nDaemon';
import { useRootStore } from '../../../stores';
import { daemonCommand, daemonRefreshAgents, useTargetTransport } from '../../../stores/daemonScope';
import { isUsableProvider } from './providerView';

import type { AgentInfo } from '@clowdy/protocol';

/** The choice that sends nothing anywhere: the chat's name stays the first words of its first message. */
const FIRST_WORDS = '$first-words';

/** Why the chosen provider cannot write a title now, in the words of a line under the row; `undefined` when it can. */
function problemOf(agent: AgentInfo): string | undefined {
    if (!agent.enabled) return m.desktop_settings_chat_name_agent_off({ provider: agent.name });
    if (agent.status !== 'ready') return m.desktop_settings_chat_name_agent_missing({ provider: agent.name });
    if (agent.signIn?.status !== 'signed-in')
        return m.desktop_settings_chat_name_agent_signed_out({ provider: agent.name });

    return undefined;
}

/**
 * Who names the chats whose own agent gives no title (`agents.setChatTitleProvider`): the first words of the message, or one provider that can write a short title. The daemon
 * saves the choice and says which providers can write one (`AgentInfo.chatTitles`); a title an agent gives by itself is used when it comes.
 */
export function ChatTitlesRow({ agents, isDisabled }: { agents: readonly AgentInfo[]; isDisabled?: boolean }) {
    const root = useRootStore();
    const transport = useTargetTransport();
    const [saving, setSaving] = useState(false);
    const selected = chatTitleAgent(agents);
    const options = [
        { id: FIRST_WORDS, label: m.desktop_settings_chat_first_words(), provider: null },
        ...agents
            .filter(agent => agent.chatTitles && isUsableProvider(agent))
            .map(agent => ({ id: agent.id, label: agent.name, provider: agent.id })),
    ];
    const problem = selected && problemOf(selected);
    // OpenCode, Pi and Hermes write with the model the person set up in them: where the message goes is theirs to know, so it is not said to stay here.
    const ownModel = selected?.chatTitles?.ownModel === true;
    // What a title costs, when the agent bills it (Copilot counts each as a premium request).
    const cost = selected?.textNote ? i18nDaemon(selected.textNote, selected.textNoteMessage) : undefined;

    async function choose(provider: string | null) {
        setSaving(true);

        const result = await daemonCommand(root, transport, { type: 'agents.setChatTitleProvider', provider });

        if (result.ok) await daemonRefreshAgents(root, transport);
        else toast.error({ message: displayError(result.error) });

        setSaving(false);
    }

    return (
        <SettingsLayout.Row
            searchId="chat.title-provider"
            icon={<TextTitle size={16} />}
            title={m.desktop_settings_copy_title_provider()}
            description={m.desktop_settings_extra_the_first_message_of_a_chat_that_its_agent_does_not_name_itself_is_sent_to_this_provider_to_write_a_short_title()}
            footer={
                (problem || ownModel || cost) && (
                    <>
                        {problem && (
                            <Text as="p" variant="sm" color="secondary">
                                {m.desktop_settings_chat_names_use_first_words({ problem })}
                            </Text>
                        )}
                        {ownModel && (
                            <Text as="p" variant="sm" color="secondary">
                                {m.desktop_settings_chat_names_own_model({ provider: selected?.name ?? '' })}
                            </Text>
                        )}
                        {cost && (
                            <Text as="p" variant="sm" color="secondary">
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
                selectedKey={selected ? (isUsableProvider(selected) ? selected.id : null) : FIRST_WORDS}
                placeholder={selected ? m.desktop_name_unavailable({ name: selected.name }) : undefined}
                onSelectionChange={(key: unknown) => {
                    const choice = options.find(option => option.id === key);

                    if (choice) void choose(choice.provider);
                }}
            >
                {option => <ListBoxItem id={option.id} text={option.label} />}
            </Select>
        </SettingsLayout.Row>
    );
}
