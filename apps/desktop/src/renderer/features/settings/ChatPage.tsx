import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
import { LAST_USED, type QueuedMessageMode } from '@clowdy/protocol';

import { hotkeys } from '../../hotkeys/registry';
import { chatListPreferences } from '../agents/chatListPreferences';
import { busyEnter } from '../chats/busyEnter';
import {
    type BlockPlace,
    composerBannerPreferences,
    SUMMARY_BLOCKS,
    type SummaryBlock,
} from '../chats/composerBannerPreferences';
import { newChatDefaults } from '../chats/newChatDefaults';
import { swipeToReply } from '../chats/swipeReplyPreference';
import { modeOf, NewChatChoices } from './NewChatChoices';
import { SharedAgentSwitch } from './SharedAgentSwitch';
import { SleepSettings } from './SleepSettings';

/** The other way of sending, which the row's description names: Cmd+Enter on macOS, Ctrl+Enter elsewhere. */
const OTHER_KEY = hotkeys.platform === 'darwin' ? '⌘ Enter' : 'Ctrl+Enter';

const CHOICES: ReadonlyArray<{ id: QueuedMessageMode; label: string; tip: string }> = [
    { id: 'steer', label: 'Steer', tip: 'Steer sends your message as soon as the agent can receive it' },
    { id: 'queue', label: 'Queue', tip: 'Waits until the agent finishes its current turn' },
];

const PLACES: ReadonlyArray<{ id: BlockPlace; label: string }> = [
    { id: 'composer', label: 'Above the message box' },
    { id: 'summary', label: 'Summary' },
    { id: 'hidden', label: 'Hidden' },
];

const BLOCKS: Record<SummaryBlock, { title: string; description: string }> = {
    agents: { title: 'Running agents', description: 'Agents, threads and background commands that work now' },
    changes: { title: 'Last run changes', description: 'The files the agent changed in its last run' },
    tasks: { title: 'Tasks', description: "The chat's tasks and their progress" },
};

/**
 * Settings > Chat: how the message box sends, whether a swipe over a message replies to it, what a new chat starts with where its project follows the app,
 * how sleep behaves during agent work, where each status block of a chat goes (above the message box, in the header's summary or nowhere), and how the Agents list looks, on this
 * computer.
 */
export function ChatPage() {
    return (
        <SettingsLayout.Page description="Choose how chats look and behave">
            <SettingsLayout.Section title="Messages">
                <SettingsLayout.Card>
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

            <NewChatChoices
                engine={newChatDefaults.engine ?? LAST_USED}
                mode={newChatDefaults.mode ?? LAST_USED}
                onEngineChange={next => newChatDefaults.setEngine(next === LAST_USED ? undefined : next)}
                onModeChange={next => newChatDefaults.setMode(modeOf(next))}
            />

            <SleepSettings />

            <SettingsLayout.Section
                title="Chat summary"
                description="Choose where each status block of a chat goes: above the message box, in the summary opened from the chat header, or nowhere"
            >
                <SettingsLayout.Card>
                    {SUMMARY_BLOCKS.map(block => (
                        <SettingsLayout.Row
                            key={block}
                            title={BLOCKS[block].title}
                            description={BLOCKS[block].description}
                            controlWidth="14rem"
                        >
                            <Select
                                size="sm"
                                items={PLACES}
                                selectedKey={composerBannerPreferences.placeOf(block)}
                                onSelectionChange={(key: unknown) => {
                                    const place = PLACES.find(option => option.id === key);

                                    if (place) composerBannerPreferences.setPlace(block, place.id);
                                }}
                            >
                                {option => <ListBoxItem id={option.id} text={option.label} />}
                            </Select>
                        </SettingsLayout.Row>
                    ))}
                </SettingsLayout.Card>
            </SettingsLayout.Section>

            <SettingsLayout.Section title="Agents list">
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        title="Show completed threads"
                        description="Show completed threads below the chat that started them"
                    >
                        <Switch
                            size="sm"
                            isSelected={chatListPreferences.showFinishedThreads}
                            onChange={show => chatListPreferences.setShowFinishedThreads(show)}
                        />
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
        </SettingsLayout.Page>
    );
}
