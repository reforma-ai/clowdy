import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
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
import { swipeToReply } from '../chats/swipeReplyPreference';
import { alwaysShowInfo } from '../sidePanel/alwaysShowInfo';
import { ArchiveRetentionRow } from './ArchiveRetentionRow';
import { modeOf, NewChatChoices } from './NewChatChoices';
import { ChatTitlesRow } from './providers/ChatTitlesRow';
import { PermissionsRow } from './providers/PermissionsRow';
import { providerAgents } from './providers/providerView';
import { ReadFailed } from './ReadFailed';
import { SharedAgentSwitch } from './SharedAgentSwitch';
import { SleepSettings } from './SleepSettings';

/** The other way of sending, which the row's description names: Cmd+Enter on macOS, Ctrl+Enter elsewhere. */
const OTHER_KEY = hotkeys.platform === 'darwin' ? '⌘ Enter' : 'Ctrl+Enter';

const CHOICES: ReadonlyArray<{ id: QueuedMessageMode; label: string; tip: string }> = [
    { id: 'steer', label: 'Steer', tip: 'Steer sends your message as soon as the agent can receive it' },
    { id: 'queue', label: 'Queue', tip: 'Waits until the agent finishes its current turn' },
];

const BLOCKS: Record<SummaryBlock, { title: string; description: string }> = {
    agents: {
        title: 'Show running agents',
        description: 'Show the agents and background commands at work above the message box',
    },
    changes: {
        title: 'Show last run changes',
        description: 'Show changed files above the message box after the agent finishes',
    },
    tasks: { title: 'Show tasks', description: "Show the chat's tasks and their progress above the message box" },
};
const VISIBILITY: { id: BannerVisibility; label: string }[] = [
    { id: 'when-info-closed', label: 'When Info is closed' },
    { id: 'always', label: 'Always' },
    { id: 'hidden', label: 'Hide' },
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
        <SettingsLayout.Page description="Choose how chats look and behave">
            <SettingsLayout.Section title="Messages">
                <SettingsLayout.Card divided>
                    <SharedAgentSwitch
                        id="promptSuggestions"
                        title="Suggest next messages"
                        description="Let supported agents suggest your next message in new sessions"
                    />
                    <SettingsLayout.Row
                        title="Send a message while the agent is working"
                        description={`Steer it into the current turn, or queue it for the next one. Press ${OTHER_KEY} to use the other option.`}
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
                        title="Swipe a message to reply"
                        description="Swipe left over a message and let go to reply to it"
                    >
                        <Switch
                            size="sm"
                            isSelected={swipeToReply.enabled}
                            onChange={enabled => swipeToReply.setEnabled(enabled)}
                        />
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>

            <SettingsLayout.Section title="Permissions">
                <SettingsLayout.Card>
                    {agents.length > 0 ? (
                        <PermissionsRow agents={providerAgents(agents)} isDisabled={status === 'loading'} />
                    ) : status === 'failed' ? (
                        <SettingsLayout.Row
                            title="Agent permissions"
                            footer={
                                <ReadFailed
                                    message={`The agents could not be loaded. ${error}`}
                                    onRetry={() => void refresh()}
                                />
                            }
                        />
                    ) : (
                        <SettingsLayout.Row
                            title="Agent permissions"
                            description={status === 'loading' ? 'Looking for agents…' : 'The daemon lists no agents'}
                        />
                    )}
                </SettingsLayout.Card>
            </SettingsLayout.Section>

            <NewChatChoices
                engine={newChatDefaults.engine ?? LAST_USED}
                mode={newChatDefaults.mode ?? LAST_USED}
                onEngineChange={next => newChatDefaults.setEngine(next === LAST_USED ? undefined : next)}
                onModeChange={next => newChatDefaults.setMode(modeOf(next))}
            >
                <SettingsLayout.Row title="Worktree" description="Where the New chat button and shortcut start a chat">
                    <Select
                        aria-label="New chat worktree"
                        size="sm"
                        items={WORKTREE_CHOICES}
                        selectedKey={newChatDefaults.worktree}
                        onSelectionChange={(key: unknown) => {
                            const choice = WORKTREE_CHOICES.find(option => option.id === key);
                            if (choice) newChatDefaults.setWorktree(choice.id);
                        }}
                    >
                        {option => <ListBoxItem id={option.id} text={option.label} />}
                    </Select>
                </SettingsLayout.Row>
                {agents.length > 0 ? (
                    <ChatTitlesRow agents={providerAgents(agents)} isDisabled={status === 'loading'} />
                ) : status === 'failed' ? (
                    <SettingsLayout.Row
                        title="Title provider"
                        footer={
                            <ReadFailed
                                message={`The agents could not be loaded. ${error}`}
                                onRetry={() => void refresh()}
                            />
                        }
                    />
                ) : (
                    <SettingsLayout.Row
                        title="Title provider"
                        description={status === 'loading' ? 'Looking for agents…' : 'The daemon lists no agents'}
                    />
                )}
            </NewChatChoices>

            <SettingsLayout.Section title="Chat info">
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        title="Always show chat info"
                        description="Show chat info when no other side panel is open"
                    >
                        <Switch
                            aria-label="Always show chat info"
                            size="sm"
                            isSelected={alwaysShowInfo.enabled}
                            onChange={enabled => alwaysShowInfo.setEnabled(enabled)}
                        />
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>

            <SettingsLayout.Section title="Above the composer">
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

            <SettingsLayout.Section title="Agents list">
                <SettingsLayout.Card divided>
                    {CHAT_LIST_OPTIONS.map(option => (
                        <SettingsLayout.Row key={option.id} title={option.title} description={option.description}>
                            <Switch size="sm" isSelected={option.isOn()} onChange={on => option.set(on)} />
                        </SettingsLayout.Row>
                    ))}
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <SettingsLayout.Section title="Archived chats">
                <SettingsLayout.Card>
                    <ArchiveRetentionRow />
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <SleepSettings />
        </SettingsLayout.Page>
    );
}

const WORKTREE_CHOICES = [
    { id: 'current', label: 'Current chat' },
    { id: 'main', label: 'Folder checkout' },
    { id: 'new', label: 'New worktree' },
] as const;
