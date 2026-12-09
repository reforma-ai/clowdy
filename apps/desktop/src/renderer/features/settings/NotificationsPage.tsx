import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { ListBoxItem, RowActionButton, RowControls } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Play, Stop } from '@clowdy/icons/12';
import { observer } from 'mobx-react-lite';

import { TEST_NOTIFICATION_ID } from '../../../shared/bridge';
import { reportTestNotificationFailure } from '../notifications/notificationErrors';
import { notificationPreferences, SOUND_OPTIONS } from '../notifications/notificationPreferences';
import { type SoundPreview, soundPreview } from '../notifications/soundPreview';

const INDICATOR_OPTIONS = [
    { id: 'header', label: 'In the header' },
    { id: 'hidden', label: 'Hidden' },
] as const;
const DELIVERY_OPTIONS = [
    { id: 'system', label: 'System notification' },
    { id: 'toast', label: 'In-app toast' },
] as const;
const SCOPE_OPTIONS = [
    { id: 'chats', label: 'Chats' },
    { id: 'chats-and-threads', label: 'Chats and threads' },
    { id: 'attention', label: 'Chats needing attention' },
    { id: 'none', label: 'None' },
] as const;
const OPEN_CHAT_OPTIONS = [
    { id: 'sound-and-notification', label: 'Sound and notification' },
    { id: 'sound', label: 'Sound only' },
    { id: 'notification', label: 'Notification only' },
    { id: 'off', label: 'Disabled' },
] as const;

export const NotificationsPage = observer(function NotificationsPage({
    preview = soundPreview,
    activitySupported = true,
}: {
    activitySupported?: boolean;
    preview?: SoundPreview;
}) {
    const preferences = notificationPreferences;
    return (
        <SettingsLayout.Page description="Choose how Clowdy notifies you about agent activity">
            <SettingsLayout.Section title="Activity indicator">
                <SettingsLayout.Card>
                    <SettingsLayout.Row title="Show activity" description="Show running agents and unread chats">
                        <Select
                            aria-label="Show activity"
                            size="sm"
                            items={INDICATOR_OPTIONS}
                            selectedKey={preferences.indicator}
                            onSelectionChange={(key: unknown) => {
                                const choice = INDICATOR_OPTIONS.find(option => option.id === key);
                                if (choice) preferences.setIndicator(choice.id);
                            }}
                        >
                            {option => <ListBoxItem id={option.id} text={option.label} />}
                        </Select>
                    </SettingsLayout.Row>
                    {window.desktop?.nativeActivity && (
                        <SettingsLayout.Row
                            title="Show in menu bar"
                            description="Keep activity available when the window is closed"
                        >
                            <Switch
                                size="sm"
                                aria-label="Show in menu bar"
                                isSelected={preferences.menuBar}
                                onChange={value => preferences.setMenuBar(value)}
                            />
                        </SettingsLayout.Row>
                    )}
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <SettingsLayout.Section
                title="Notifications"
                description={
                    window.desktop && (!window.desktop.showNotification || !window.desktop.notificationFailureDetails)
                        ? 'Update the app to show system notifications; in-app notifications are still available'
                        : !activitySupported
                          ? 'Update the daemon to enable notifications'
                          : undefined
                }
            >
                <SettingsLayout.Card divided>
                    <SettingsLayout.Row
                        title="Notify me about"
                        description="Choose which chat events play sounds and show notifications"
                    >
                        <Select
                            aria-label="Notify me about"
                            size="sm"
                            items={SCOPE_OPTIONS}
                            selectedKey={preferences.scope}
                            onSelectionChange={(key: unknown) => {
                                const choice = SCOPE_OPTIONS.find(option => option.id === key);
                                if (choice) preferences.setScope(choice.id);
                            }}
                        >
                            {option => <ListBoxItem id={option.id} text={option.label} />}
                        </Select>
                    </SettingsLayout.Row>

                    <SettingsLayout.Row
                        title="In the open chat"
                        description="What happens when the chat is open and the window is focused"
                    >
                        <Select
                            aria-label="In the open chat"
                            size="sm"
                            items={OPEN_CHAT_OPTIONS}
                            selectedKey={preferences.openChat}
                            onSelectionChange={(key: unknown) => {
                                const choice = OPEN_CHAT_OPTIONS.find(option => option.id === key);
                                if (choice) preferences.setOpenChat(choice.id);
                            }}
                        >
                            {option => <ListBoxItem id={option.id} text={option.label} />}
                        </Select>
                    </SettingsLayout.Row>

                    <SettingsLayout.Row
                        title="Show notifications as"
                        description={
                            preferences.delivery === 'system'
                                ? 'Allow notifications in your system settings; if delivery fails, an in-app toast appears'
                                : 'Toasts appear in the bottom-right corner of the app'
                        }
                    >
                        <Box direction="row" align="center" gap="sm">
                            {preferences.delivery === 'system' && (
                                <Button
                                    size="sm"
                                    variant="ghost"
                                    onPress={() => {
                                        if (
                                            !window.desktop?.showNotification ||
                                            !window.desktop.notificationFailureDetails
                                        ) {
                                            reportTestNotificationFailure();
                                            return;
                                        }
                                        void window.desktop
                                            .showNotification({
                                                title: 'Clowdy',
                                                body: 'System notifications are working',
                                                projectId: TEST_NOTIFICATION_ID,
                                                chatId: TEST_NOTIFICATION_ID,
                                            })
                                            .catch(reportTestNotificationFailure);
                                    }}
                                >
                                    Test notification
                                </Button>
                            )}
                            <Select
                                aria-label="Show notifications as"
                                size="sm"
                                items={DELIVERY_OPTIONS}
                                selectedKey={preferences.delivery}
                                onSelectionChange={(key: unknown) => {
                                    const choice = DELIVERY_OPTIONS.find(option => option.id === key);
                                    if (choice) preferences.setDelivery(choice.id);
                                }}
                            >
                                {option => <ListBoxItem id={option.id} text={option.label} />}
                            </Select>
                        </Box>
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        title="Replies while agents work"
                        description="Notify when a chat replies while nested agents or threads are still working"
                    >
                        <Switch
                            size="sm"
                            aria-label="Replies while agents work"
                            isSelected={preferences.intermediateReply}
                            onChange={value => preferences.setIntermediateReply(value)}
                        />
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <SettingsLayout.Section
                title="Sounds"
                description="Sounds follow your choices in Notify me about and In the open chat"
            >
                <SettingsLayout.Card divided>
                    <SoundRow
                        title="Chat completed"
                        value={preferences.completionSound}
                        onSelect={value => preferences.setCompletionSound(value)}
                        preview={preview}
                    />
                    <SoundRow
                        title="Attention needed"
                        value={preferences.attentionSound}
                        onSelect={value => preferences.setAttentionSound(value)}
                        preview={preview}
                    />
                </SettingsLayout.Card>
            </SettingsLayout.Section>
        </SettingsLayout.Page>
    );
});

function SoundRow({
    title,
    value,
    onSelect,
    preview,
}: {
    title: string;
    value: string;
    onSelect: (sound: string) => void;
    preview: SoundPreview;
}) {
    return (
        <SettingsLayout.Row title={title}>
            <Select
                aria-label={`${title} sound`}
                size="sm"
                items={SOUND_OPTIONS}
                selectedKey={value}
                // The selected row's own content would put its Play button in the trigger.
                valueDisplay="text"
                onSelectionChange={(key: unknown) => {
                    if (typeof key === 'string' && SOUND_OPTIONS.some(option => option.id === key)) onSelect(key);
                }}
            >
                {option => (
                    <ListBoxItem
                        id={option.id}
                        text={option.label}
                        endAffix={option.id === 'none' ? undefined : <PreviewButton sound={option} preview={preview} />}
                    />
                )}
            </Select>
        </SettingsLayout.Row>
    );
}

/** Plays a sound from its row in the list, and stops it while it plays. A component of its own, so that it follows the player without the list drawing again. */
const PreviewButton = observer(function PreviewButton({
    sound,
    preview,
}: {
    sound: { id: string; label: string };
    preview: SoundPreview;
}) {
    const playing = preview.playing === sound.id;
    return (
        <RowControls>
            <RowActionButton
                icon={playing ? <Stop /> : <Play />}
                label={`${playing ? 'Stop' : 'Play'} ${sound.label}`}
                tooltip={null}
                onPress={() => preview.toggle(sound.id)}
            />
        </RowControls>
    );
});
