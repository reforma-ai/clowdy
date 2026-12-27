import { Input } from '@clowdy/components/Input';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
import * as m from '@clowdy/i18n/messages';
import { LAST_USED, type QueuedMessageMode } from '@clowdy/protocol';
import { type ReactNode, useEffect } from 'react';

import { hotkeys } from '../../hotkeys/registry';
import { useAgents, useRootStore } from '../../stores';
import { CHAT_LIST_OPTIONS } from '../agents/chatListPreferences';
import { busyEnter } from '../chats/busyEnter';
import {
    type BannerVisibility,
    composerBannerPreferences,
    SUMMARY_BLOCKS,
    type SummaryBlock,
} from '../chats/composerBannerPreferences';
import { idleContextPreference } from '../chats/idleContextPreference';
import { newChatDefaults } from '../chats/newChatDefaults';
import { recapPreference } from '../chats/recapPreference';
import { swipeToReply } from '../chats/swipeReplyPreference';
import { ArchiveRetentionRow } from './ArchiveRetentionRow';
import { InfoPanelSettings } from './InfoPanelSettings';
import { autopilotLevelOf, NewChatChoices } from './NewChatChoices';
import { ChatTitlesRow } from './providers/ChatTitlesRow';
import { providerAgents } from './providers/providerView';
import { ReadFailed } from './ReadFailed';
import { SharedAgentSwitch } from './SharedAgentSwitch';
import { SleepSettings } from './SleepSettings';

/** The other way of sending, which the row's description names: Cmd+Enter on macOS, Ctrl+Enter elsewhere. */
const OTHER_KEY = hotkeys.platform === 'darwin' ? '⌘ Enter' : 'Ctrl+Enter';

const CHOICES: ReadonlyArray<{ id: QueuedMessageMode; label: string; tip: string }> = [
    {
        id: 'steer',
        get label() {
            return m.desktop_settings_copy_steer();
        },
        get tip() {
            return m.desktop_settings_copy_steer_sends_your_message_as_soon_as_the_agent_can_receive_it();
        },
    },
    {
        id: 'queue',
        get label() {
            return m.desktop_settings_copy_queue();
        },
        get tip() {
            return m.desktop_settings_copy_waits_until_the_agent_finishes_its_current_turn();
        },
    },
];

const BLOCKS: Record<SummaryBlock, { title: string; description: string }> = {
    agents: {
        get title() {
            return m.desktop_settings_chat_show_running();
        },
        get description() {
            return m.desktop_settings_chat_show_running_desc();
        },
    },
    changes: {
        get title() {
            return m.desktop_settings_chat_show_last_run();
        },
        get description() {
            return m.desktop_settings_chat_show_last_run_desc();
        },
    },
    tasks: {
        get title() {
            return m.desktop_settings_chat_show_tasks();
        },
        get description() {
            return m.desktop_settings_chat_show_tasks_desc();
        },
    },
    workProgress: {
        get title() {
            return m.desktop_settings_chat_show_work_progress();
        },
        get description() {
            return m.desktop_settings_chat_show_work_progress_desc();
        },
    },
};
const VISIBILITY: { id: BannerVisibility; label: string }[] = [
    {
        id: 'when-info-closed',
        get label() {
            return m.desktop_settings_copy_when_info_is_closed();
        },
    },
    {
        id: 'always',
        get label() {
            return m.desktop_settings_copy_always();
        },
    },
    {
        id: 'hidden',
        get label() {
            return m.desktop_settings_copy_hide();
        },
    },
];

/**
 * Settings > Chat: how the message box sends, whether a swipe over a message replies to it, what a new chat starts with where its project follows the app,
 * how sleep behaves during agent work, which status blocks of a chat stand above the message box (the summary holds them all), and how the Agents list looks, on this computer.
 */
export function ChatPage() {
    const { agents, status, error, refresh } = useAgents();
    const root = useRootStore();
    useEffect(() => {
        void root.refreshAgents();
    }, [root]);
    const providers = providerAgents(agents);
    const agentDependentRow = (title: string, render: () => ReactNode) =>
        agents.length > 0 ? (
            render()
        ) : status === 'failed' ? (
            <SettingsLayout.Row
                title={title}
                footer={
                    <ReadFailed message={`The agents could not be loaded. ${error}`} onRetry={() => void refresh()} />
                }
            />
        ) : (
            <SettingsLayout.Row
                title={title}
                description={
                    status === 'loading'
                        ? m.desktop_settings_providers_looking()
                        : m.desktop_settings_providers_not_listed()
                }
            />
        );

    return (
        <SettingsLayout.Page description={m.desktop_settings_copy_choose_how_chats_look_and_behave()}>
            <SettingsLayout.Section title={m.desktop_settings_copy_messages()} searchId="chat.messages">
                <SettingsLayout.Card divided>
                    <SettingsLayout.Row
                        searchId="chat.busy-enter"
                        title={m.desktop_settings_copy_send_a_message_while_the_agent_is_working()}
                        description={m.desktop_settings_chat_busy_enter_help({ shortcut: OTHER_KEY })}
                    >
                        <ToggleButtonGroup
                            size="sm"
                            selectedKeys={[busyEnter.mode]}
                            onSelectionChange={keys => {
                                const next = CHOICES.find(choice => keys.has(choice.id));

                                if (next) busyEnter.setMode(next.id);
                            }}
                        >
                            {CHOICES.map(choice => (
                                <ToggleButtonGroupItem key={choice.id} value={choice.id} tooltip={choice.tip}>
                                    {choice.label}
                                </ToggleButtonGroupItem>
                            ))}
                        </ToggleButtonGroup>
                    </SettingsLayout.Row>

                    <SettingsLayout.Row
                        searchId="chat.swipe-reply"
                        title={m.desktop_settings_copy_swipe_a_message_to_reply()}
                        description={m.desktop_settings_copy_swipe_left_over_a_message_and_let_go_to_reply_to_it()}
                    >
                        <Switch
                            size="sm"
                            isSelected={swipeToReply.enabled}
                            onChange={enabled => swipeToReply.setEnabled(enabled)}
                        />
                    </SettingsLayout.Row>
                    <SharedAgentSwitch
                        id="promptSuggestions"
                        searchId="chat.prompt-suggestions"
                        title={m.desktop_settings_copy_suggest_next_messages()}
                        description={m.desktop_settings_copy_let_supported_agents_suggest_your_next_message_in_new_sessions()}
                    />
                    <SettingsLayout.Row
                        searchId="chat.recaps"
                        title={m.desktop_settings_copy_show_recaps()}
                        description={m.desktop_settings_copy_show_short_summaries_and_progress_checklists_below_agent_messages()}
                    >
                        <Switch
                            size="sm"
                            isSelected={recapPreference.enabled}
                            onChange={enabled => recapPreference.setEnabled(enabled)}
                        />
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>

            <SettingsLayout.Section title={m.desktop_settings_chat_context()} searchId="chat.context">
                <SettingsLayout.Card divided>
                    <SettingsLayout.Row
                        searchId="chat.idle-context"
                        title={m.desktop_settings_chat_idle_context()}
                        description={m.desktop_settings_chat_idle_context_description()}
                    >
                        <Switch
                            aria-label={m.desktop_settings_chat_idle_context()}
                            size="sm"
                            isSelected={idleContextPreference.enabled}
                            onChange={enabled => idleContextPreference.setEnabled(enabled)}
                        />
                    </SettingsLayout.Row>
                    {idleContextPreference.enabled && (
                        <SettingsLayout.Row
                            title={m.desktop_settings_chat_idle_context_threshold()}
                            description={m.desktop_settings_chat_idle_context_threshold_description()}
                            controlWidth
                        >
                            <Input
                                aria-label={m.desktop_settings_chat_idle_context_threshold()}
                                size="sm"
                                type="number"
                                minValue={1}
                                maxValue={Number.MAX_SAFE_INTEGER}
                                value={idleContextPreference.threshold}
                                onChange={value => idleContextPreference.setThreshold(value)}
                            />
                        </SettingsLayout.Row>
                    )}
                </SettingsLayout.Card>
            </SettingsLayout.Section>

            <SettingsLayout.Section title={m.desktop_settings_copy_above_the_composer()} searchId="chat.above-composer">
                <SettingsLayout.Card divided>
                    {SUMMARY_BLOCKS.map(block => (
                        <SettingsLayout.Row
                            key={block}
                            title={BLOCKS[block].title}
                            description={BLOCKS[block].description}
                        >
                            <Select
                                aria-label={BLOCKS[block].title}
                                size="sm"
                                items={VISIBILITY}
                                selectedKey={composerBannerPreferences.above[block]}
                                onSelectionChange={(key: unknown) => {
                                    const choice = VISIBILITY.find(option => option.id === key);
                                    if (choice) composerBannerPreferences.setVisibility(block, choice.id);
                                }}
                            >
                                {option => <ListBoxItem id={option.id} text={option.label} />}
                            </Select>
                        </SettingsLayout.Row>
                    ))}
                </SettingsLayout.Card>
            </SettingsLayout.Section>

            <InfoPanelSettings />

            <NewChatChoices
                engine={newChatDefaults.engine ?? LAST_USED}
                mode={newChatDefaults.autopilotLevel ?? newChatDefaults.mode ?? LAST_USED}
                onEngineChange={next => newChatDefaults.setEngine(next === LAST_USED ? undefined : next)}
                onModeChange={next => newChatDefaults.setAutopilotLevel(autopilotLevelOf(next))}
            >
                {agentDependentRow(m.desktop_settings_copy_title_provider(), () => (
                    <ChatTitlesRow agents={providers} isDisabled={status === 'loading'} />
                ))}
            </NewChatChoices>

            <SettingsLayout.Section title={m.desktop_settings_copy_agents_list()} searchId="chat.agents-list">
                <SettingsLayout.Card divided>
                    {CHAT_LIST_OPTIONS.map(option => (
                        <SettingsLayout.Row key={option.id} title={option.title} description={option.description}>
                            <Switch size="sm" isSelected={option.isOn()} onChange={on => option.set(on)} />
                        </SettingsLayout.Row>
                    ))}
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <SettingsLayout.Section title={m.desktop_settings_copy_archived_chats()}>
                <SettingsLayout.Card>
                    <ArchiveRetentionRow />
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <SleepSettings />
        </SettingsLayout.Page>
    );
}
