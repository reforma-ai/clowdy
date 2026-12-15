import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
import * as m from '@clowdy/i18n/messages';
import { LAST_USED, type QueuedMessageMode } from '@clowdy/protocol';
import { useEffect } from 'react';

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
import { newChatDefaults } from '../chats/newChatDefaults';
import { recapPreference } from '../chats/recapPreference';
import { swipeToReply } from '../chats/swipeReplyPreference';
import { ArchiveRetentionRow } from './ArchiveRetentionRow';
import { autopilotLevelOf, NewChatChoices } from './NewChatChoices';
import { ChatTitlesRow } from './providers/ChatTitlesRow';
import { PermissionsRow } from './providers/PermissionsRow';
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
    return (
        <SettingsLayout.Page description={m.desktop_settings_copy_choose_how_chats_look_and_behave()}>
            <SettingsLayout.Section title={m.desktop_settings_copy_messages()}>
                <SettingsLayout.Card divided>
                    <SharedAgentSwitch
                        id="promptSuggestions"
                        title={m.desktop_settings_copy_suggest_next_messages()}
                        description={m.desktop_settings_copy_let_supported_agents_suggest_your_next_message_in_new_sessions()}
                    />
                    <SettingsLayout.Row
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
                        title={m.desktop_settings_copy_swipe_a_message_to_reply()}
                        description={m.desktop_settings_copy_swipe_left_over_a_message_and_let_go_to_reply_to_it()}
                    >
                        <Switch
                            size="sm"
                            isSelected={swipeToReply.enabled}
                            onChange={enabled => swipeToReply.setEnabled(enabled)}
                        />
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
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

            <SettingsLayout.Section title={m.desktop_settings_copy_permissions()}>
                <SettingsLayout.Card>
                    {agents.length > 0 ? (
                        <PermissionsRow agents={providerAgents(agents)} isDisabled={status === 'loading'} />
                    ) : status === 'failed' ? (
                        <SettingsLayout.Row
                            title={m.desktop_settings_copy_agent_permissions()}
                            footer={
                                <ReadFailed
                                    message={`The agents could not be loaded. ${error}`}
                                    onRetry={() => void refresh()}
                                />
                            }
                        />
                    ) : (
                        <SettingsLayout.Row
                            title={m.desktop_settings_copy_agent_permissions()}
                            description={
                                status === 'loading'
                                    ? m.desktop_settings_providers_looking()
                                    : m.desktop_settings_providers_not_listed()
                            }
                        />
                    )}
                </SettingsLayout.Card>
            </SettingsLayout.Section>

            <NewChatChoices
                engine={newChatDefaults.engine ?? LAST_USED}
                mode={newChatDefaults.autopilotLevel ?? newChatDefaults.mode ?? LAST_USED}
                onEngineChange={next => newChatDefaults.setEngine(next === LAST_USED ? undefined : next)}
                onModeChange={next => newChatDefaults.setAutopilotLevel(autopilotLevelOf(next))}
            >
                {agents.length > 0 ? (
                    <ChatTitlesRow agents={providerAgents(agents)} isDisabled={status === 'loading'} />
                ) : status === 'failed' ? (
                    <SettingsLayout.Row
                        title={m.desktop_settings_copy_title_provider()}
                        footer={
                            <ReadFailed
                                message={`The agents could not be loaded. ${error}`}
                                onRetry={() => void refresh()}
                            />
                        }
                    />
                ) : (
                    <SettingsLayout.Row
                        title={m.desktop_settings_copy_title_provider()}
                        description={
                            status === 'loading'
                                ? m.desktop_settings_providers_looking()
                                : m.desktop_settings_providers_not_listed()
                        }
                    />
                )}
            </NewChatChoices>

            <SettingsLayout.Section title={m.desktop_settings_copy_above_the_composer()}>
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

            <SettingsLayout.Section title={m.desktop_settings_copy_agents_list()}>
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
