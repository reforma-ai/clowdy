import { Input } from '@clowdy/components/Input';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
import * as m from '@clowdy/i18n/messages';
import {
    Checkbox,
    Diff,
    Enter,
    Lightbulb,
    Oclock,
    Reply,
    Robot,
    RobotDone,
    Summary,
    TaskProgress,
    TextTitle,
    Tokens,
    Workflow,
} from '@clowdy/icons/14';
import { LAST_USED, type QueuedMessageMode } from '@clowdy/protocol';
import { useEffect } from 'react';

import { hotkeys } from '../../hotkeys/registry';
import { useAgents, useRootStore } from '../../stores';
import { daemonRefreshAgents, useTargetTransport } from '../../stores/daemonScope';
import { CHAT_LIST_OPTIONS } from '../agents/chatListPreferences';
import { busyEnter } from '../chats/busyEnter';
import {
    type BannerVisibility,
    composerBannerPreferences,
    SUMMARY_BLOCKS,
    type SummaryBlock,
} from '../chats/composerBannerPreferences';
import { idleContextPreference } from '../chats/idleContextPreference';
import { AUTOMATIC_AGENT, newChatDefaults } from '../chats/newChatDefaults';
import { recapPreference } from '../chats/recapPreference';
import { swipeToReply } from '../chats/swipeReplyPreference';
import { ArchiveRetentionRow } from './ArchiveRetentionRow';
import { ChatWidgetsRow } from './ChatWidgetsRow';
import { autopilotLevelOf, NewChatChoices } from './NewChatChoices';
import { ChatTitlesRow } from './providers/ChatTitlesRow';
import { ImageGenerationRows } from './providers/ImageGenerationRows';
import { providerAgents } from './providers/providerView';
import { ReadFailed } from './ReadFailed';
import { DeviceSettingsSection } from './SettingsDaemonScope';
import { SharedAgentSwitch } from './SharedAgentSwitch';

import type { ReactNode } from 'react';
import type { ChatListOption } from '../agents/chatListPreferences';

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

const BLOCKS: Record<SummaryBlock, { icon: ReactNode; title: string; description: string }> = {
    agents: {
        icon: <Robot size={16} />,
        get title() {
            return m.desktop_settings_chat_show_running();
        },
        get description() {
            return m.desktop_settings_chat_show_running_desc();
        },
    },
    tasks: {
        icon: <Checkbox size={16} />,
        get title() {
            return m.desktop_settings_chat_show_tasks();
        },
        get description() {
            return m.desktop_settings_chat_show_tasks_desc();
        },
    },
    workProgress: {
        icon: <TaskProgress size={16} />,
        get title() {
            return m.desktop_settings_chat_show_work_progress();
        },
        get description() {
            return m.desktop_settings_chat_show_work_progress_desc();
        },
    },
    ci: {
        icon: <Workflow size={16} />,
        get title() {
            return m.desktop_settings_chat_show_ci();
        },
        get description() {
            return m.desktop_settings_chat_show_ci_desc();
        },
    },
    lastRun: {
        icon: <Diff size={16} />,
        get title() {
            return m.desktop_settings_chat_show_last_run();
        },
        get description() {
            return m.desktop_settings_chat_show_last_run_desc();
        },
    },
};

const CHAT_LIST_ICONS: Record<ChatListOption['id'], ReactNode> = {
    active: <Robot size={16} />,
    completed: <RobotDone size={16} />,
    progress: <TaskProgress size={16} />,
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
 * which status blocks of a chat stand above the message box (the summary holds them all), and how the Agents list looks, on this computer. What the daemon of a device
 * decides for its chats is apart, under the device it is for.
 */
export function ChatPage() {
    const { ui } = useRootStore();

    return (
        <SettingsLayout.Page description={m.desktop_settings_copy_choose_how_chats_look_and_behave()}>
            <SettingsLayout.Section title={m.desktop_settings_copy_messages()} searchId="chat.messages">
                <SettingsLayout.Card divided>
                    <SettingsLayout.Row
                        searchId="chat.busy-enter"
                        icon={<Enter size={16} />}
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

                    {!ui.compact && (
                        <SettingsLayout.Row
                            searchId="chat.swipe-reply"
                            icon={<Reply size={16} />}
                            title={m.desktop_settings_copy_swipe_a_message_to_reply()}
                            description={m.desktop_settings_copy_swipe_left_over_a_message_and_let_go_to_reply_to_it()}
                        >
                            <Switch
                                size="sm"
                                isSelected={swipeToReply.enabled}
                                onChange={enabled => swipeToReply.setEnabled(enabled)}
                            />
                        </SettingsLayout.Row>
                    )}
                    <SettingsLayout.Row
                        searchId="chat.recaps"
                        icon={<Summary size={16} />}
                        title={m.desktop_settings_copy_show_recaps()}
                        description={m.desktop_settings_copy_show_short_summaries_and_progress_checklists_below_agent_messages()}
                    >
                        <Switch
                            size="sm"
                            isSelected={recapPreference.enabled}
                            onChange={enabled => recapPreference.setEnabled(enabled)}
                        />
                    </SettingsLayout.Row>
                    <ChatWidgetsRow />
                </SettingsLayout.Card>
            </SettingsLayout.Section>

            <SettingsLayout.Section title={m.desktop_settings_chat_context()} searchId="chat.context">
                <SettingsLayout.Card divided>
                    <SettingsLayout.Row
                        searchId="chat.idle-context"
                        icon={<Oclock size={16} />}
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
                            icon={<Tokens size={16} />}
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
                            icon={BLOCKS[block].icon}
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

            <NewChatChoices
                engine={newChatDefaults.agent ?? AUTOMATIC_AGENT}
                mode={newChatDefaults.autopilotLevel ?? newChatDefaults.mode ?? LAST_USED}
                onEngineChange={next => newChatDefaults.setEngine(next)}
                onModeChange={next => newChatDefaults.setAutopilotLevel(autopilotLevelOf(next))}
            />

            <SettingsLayout.Section title={m.desktop_settings_copy_agents_list()} searchId="chat.agents-list">
                <SettingsLayout.Card divided>
                    {CHAT_LIST_OPTIONS.map(option => (
                        <SettingsLayout.Row
                            key={option.id}
                            searchId={`chat.agents-list.${option.id}`}
                            icon={CHAT_LIST_ICONS[option.id]}
                            title={option.title}
                            description={option.description}
                        >
                            <Switch size="sm" isSelected={option.isOn()} onChange={on => option.set(on)} />
                        </SettingsLayout.Row>
                    ))}
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <DeviceSettingsSection>
                <DeviceChatRows />
            </DeviceSettingsSection>
        </SettingsLayout.Page>
    );
}

/** What the daemon of the chosen device does for its chats: it names them, suggests the next message and deletes the archived ones. */
function DeviceChatRows() {
    const root = useRootStore();
    const transport = useTargetTransport();
    const { agents, status, error, refresh } = useAgents();
    useEffect(() => {
        void daemonRefreshAgents(root, transport);
    }, [root, transport]);

    return (
        <>
            {agents.length > 0 ? (
                <>
                    <ChatTitlesRow agents={providerAgents(agents)} isDisabled={status === 'loading'} />
                    <ImageGenerationRows agents={providerAgents(agents)} isDisabled={status === 'loading'} />
                </>
            ) : (
                <SettingsLayout.Row
                    searchId="chat.title-provider"
                    icon={<TextTitle size={16} />}
                    title={m.desktop_settings_copy_title_provider()}
                    description={
                        status === 'loading'
                            ? m.desktop_settings_providers_looking()
                            : status === 'ready'
                              ? m.desktop_settings_providers_not_listed()
                              : undefined
                    }
                    footer={status === 'failed' && <ReadFailed message={error} onRetry={() => void refresh()} />}
                />
            )}
            <SharedAgentSwitch
                id="promptSuggestions"
                searchId="chat.prompt-suggestions"
                icon={<Lightbulb size={16} />}
                title={m.desktop_settings_copy_suggest_next_messages()}
                description={m.desktop_settings_copy_let_supported_agents_suggest_your_next_message_in_new_sessions()}
            />
            <ArchiveRetentionRow />
        </>
    );
}
