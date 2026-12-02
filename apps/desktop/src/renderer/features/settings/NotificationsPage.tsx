import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { observer } from 'mobx-react-lite';

import { TEST_NOTIFICATION_ID } from '../../../shared/bridge';
import { reportTestNotificationFailure } from '../notifications/notificationErrors';
import { notificationPreferences, SOUND_OPTIONS } from '../notifications/notificationPreferences';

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

export const NotificationsPage = observer(function NotificationsPage({
    playSound,
    activitySupported = true,
}: {
    activitySupported?: boolean;
    playSound: (sound: string) => void;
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
                        description="Choose which chat events show a notification"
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
                        title="Notify in the open chat"
                        description="Show notifications and play sounds even when the chat is open and the window is focused"
                    >
                        <Switch
                            aria-label="Notify in the open chat"
                            size="sm"
                            isSelected={preferences.playInOpenChat}
                            onChange={value => preferences.setPlayInOpenChat(value)}
                        />
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <SettingsLayout.Section
                title="Sounds"
                description="Sounds play for chats and threads independently of notifications"
            >
                <SettingsLayout.Card divided>
                    <SoundRow
                        title="Chat completed"
                        value={preferences.completionSound}
                        onSelect={value => preferences.setCompletionSound(value)}
                        playSound={playSound}
                    />
                    <SoundRow
                        title="Attention needed"
                        value={preferences.attentionSound}
                        onSelect={value => preferences.setAttentionSound(value)}
                        playSound={playSound}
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
    playSound,
}: {
    title: string;
    value: string;
    onSelect: (sound: string) => void;
    playSound: (sound: string) => void;
}) {
    return (
        <SettingsLayout.Row title={title}>
            <Box direction="row" align="center" gap="sm">
                <Select
                    aria-label={`${title} sound`}
                    size="sm"
                    items={SOUND_OPTIONS}
                    selectedKey={value}
                    onSelectionChange={(key: unknown) => {
                        if (typeof key === 'string' && SOUND_OPTIONS.some(option => option.id === key)) onSelect(key);
                    }}
                >
                    {option => <ListBoxItem id={option.id} text={option.label} />}
                </Select>
                <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`Play ${title.toLowerCase()} sound`}
                    isDisabled={value === 'none'}
                    onPress={() => playSound(value)}
                >
                    Play
                </Button>
            </Box>
        </SettingsLayout.Row>
    );
}
