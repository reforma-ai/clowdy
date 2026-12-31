import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { ListBoxItem, RowActionButton, RowControls } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import * as m from '@clowdy/i18n/messages';
import { Play, Stop } from '@clowdy/icons/12';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { TEST_NOTIFICATION_ID } from '../../bridge/bridge';
import { getMobilePlatformHooks } from '../../platform/mobileHooks';
import { LinkButton } from '../../shared/LinkButton';
import { reportTestNotificationFailure } from '../notifications/notificationErrors';
import { notificationPreferences, SOUND_OPTIONS } from '../notifications/notificationPreferences';
import { type SoundPreview, soundPreview } from '../notifications/soundPreview';
import { AccessTitle, SystemAccessRow } from './SystemAccessControls';

import type { MobileNotificationPermission, MobileNotifications, WebPushInstallHint } from '../../platform/mobileHooks';

const MOBILE_APP_RELEASES_URL = 'https://github.com/reforma-ai/clowdy/releases/tag/mobile';

const INDICATOR_OPTIONS = [
    {
        id: 'auto',
        get label() {
            return m.desktop_settings_activity_automatic();
        },
    },
    {
        id: 'hidden',
        get label() {
            return m.desktop_settings_copy_hidden();
        },
    },
    {
        id: 'header',
        get label() {
            return m.desktop_settings_copy_in_the_app_header();
        },
    },
    {
        id: 'menu-bar',
        get label() {
            return window.desktop?.platform === 'win32'
                ? m.desktop_settings_copy_in_system_tray()
                : m.desktop_settings_copy_in_menu_bar();
        },
    },
    {
        id: 'notch',
        get label() {
            return m.desktop_settings_copy_next_to_the_notch();
        },
    },
    {
        id: 'dynamic-island',
        get label() {
            return m.desktop_settings_copy_dynamic_island();
        },
    },
] as const;
const DELIVERY_OPTIONS = [
    {
        id: 'system',
        get label() {
            return m.desktop_settings_copy_system_notification();
        },
    },
    {
        id: 'toast',
        get label() {
            return m.desktop_settings_copy_in_app_toast();
        },
    },
    {
        id: 'island',
        get label() {
            return m.desktop_settings_copy_island_notification();
        },
    },
] as const;
const SCOPE_OPTIONS = [
    {
        id: 'chats',
        get label() {
            return m.desktop_settings_copy_chats();
        },
    },
    {
        id: 'chats-and-threads',
        get label() {
            return m.desktop_settings_copy_chats_and_threads();
        },
    },
    {
        id: 'attention',
        get label() {
            return m.desktop_settings_copy_chats_needing_attention();
        },
    },
    {
        id: 'none',
        get label() {
            return m.desktop_settings_copy_none();
        },
    },
] as const;
const OPEN_CHAT_OPTIONS = [
    {
        id: 'sound-and-notification',
        get label() {
            return m.desktop_settings_copy_sound_and_notification();
        },
    },
    {
        id: 'sound',
        get label() {
            return m.desktop_settings_copy_sound_only();
        },
    },
    {
        id: 'notification',
        get label() {
            return m.desktop_settings_copy_notification_only();
        },
    },
    {
        id: 'off',
        get label() {
            return m.desktop_settings_copy_disabled();
        },
    },
] as const;

export const NotificationsPage = observer(function NotificationsPage({
    preview = soundPreview,
    activitySupported = true,
}: {
    activitySupported?: boolean;
    preview?: SoundPreview;
}) {
    const preferences = notificationPreferences;
    const { notifications, webPushInstallHint } = getMobilePlatformHooks();
    const [testNotificationFailed, setTestNotificationFailed] = useState(false);
    useEffect(() => {
        const stopFailure = window.desktop?.onNotificationFailure?.(() => setTestNotificationFailed(true));
        const clearOnFocus = () => setTestNotificationFailed(false);
        window.addEventListener('focus', clearOnFocus);
        return () => {
            stopFailure?.();
            window.removeEventListener('focus', clearOnFocus);
        };
    }, []);
    useEffect(() => {
        const bridge = window.desktop?.nativeActivity;
        if (!bridge?.capabilities) return;
        let active = true;
        void bridge.capabilities().then(caps => {
            if (active && caps) preferences.setCapabilities(caps);
        });
        const stop = bridge.onCapabilitiesChange?.(caps => preferences.setCapabilities(caps));
        return () => {
            active = false;
            stop?.();
        };
    }, [preferences]);

    const capabilities = preferences.resolvedCapabilities();
    // Without a notch or an island the automatic choice is the header, which is on the list already.
    const offersAuto = capabilities.notch || (capabilities.dynamicIsland && !!capabilities.islandDisplay);
    const indicatorOptions = INDICATOR_OPTIONS.filter(option => {
        if (option.id === 'auto') return offersAuto;
        if (option.id === 'menu-bar') return capabilities.tray;
        if (option.id === 'notch') return capabilities.notch;
        if (option.id === 'dynamic-island') return capabilities.dynamicIsland;
        return true;
    });
    const effective = preferences.effectiveIndicator(capabilities);
    const showsIdleSwitch = effective === 'notch' || effective === 'dynamic-island';
    const deliveryOptions = DELIVERY_OPTIONS.filter(option => option.id !== 'island' || showsIdleSwitch);
    const effectiveDelivery = preferences.effectiveDelivery(capabilities);
    return (
        <SettingsLayout.Page
            description={m.desktop_settings_extra_choose_how_clowdy_notifies_you_about_agent_activity()}
        >
            <SettingsLayout.Section
                title={m.desktop_settings_extra_activity_indicator()}
                searchId="notifications.activity"
            >
                <SettingsLayout.Card divided={showsIdleSwitch}>
                    <SettingsLayout.Row
                        searchId="notifications.show-activity"
                        title={m.desktop_settings_extra_show_activity()}
                        description={m.desktop_settings_extra_show_running_agents_and_unread_chats()}
                    >
                        <Select
                            aria-label={m.desktop_settings_extra_show_activity()}
                            size="sm"
                            items={indicatorOptions}
                            selectedKey={offersAuto && preferences.indicator === 'auto' ? 'auto' : effective}
                            onSelectionChange={(key: unknown) => {
                                const choice = indicatorOptions.find(option => option.id === key);
                                if (choice) preferences.setIndicator(choice.id);
                            }}
                        >
                            {option => <ListBoxItem id={option.id} text={option.label} />}
                        </Select>
                    </SettingsLayout.Row>
                    {showsIdleSwitch && (
                        <SettingsLayout.Row
                            searchId="notifications.hide-idle"
                            title={m.desktop_settings_extra_hide_activity_when_idle()}
                            description={m.desktop_settings_extra_hide_activity_when_idle_description()}
                        >
                            <Switch
                                aria-label={m.desktop_settings_extra_hide_activity_when_idle()}
                                isSelected={preferences.hideIdleActivity}
                                onChange={selected => preferences.setHideIdleActivity(selected)}
                            />
                        </SettingsLayout.Row>
                    )}
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <SettingsLayout.Section
                searchId="notifications.section"
                title={m.desktop_notifications()}
                description={
                    window.desktop && (!window.desktop.showNotification || !window.desktop.notificationFailureDetails)
                        ? m.desktop_settings_notifications_update_app()
                        : !activitySupported
                          ? m.desktop_settings_notifications_update_daemon()
                          : undefined
                }
            >
                <SettingsLayout.Card divided>
                    <SettingsLayout.Row
                        searchId="notifications.notify-about"
                        title={m.desktop_settings_extra_notify_me_about()}
                        description={m.desktop_settings_extra_choose_which_chat_events_play_sounds_and_show_notifications()}
                    >
                        <Select
                            aria-label={m.desktop_settings_extra_notify_me_about()}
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
                        searchId="notifications.open-chat"
                        title={m.desktop_settings_extra_in_the_open_chat()}
                        description={m.desktop_settings_extra_what_happens_when_the_chat_is_open_and_the_window_is_focused()}
                    >
                        <Select
                            aria-label={m.desktop_settings_extra_in_the_open_chat()}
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

                    {notifications ? (
                        <MobileNotificationAccess notifications={notifications} />
                    ) : webPushInstallHint ? (
                        <WebPushInstallRow platform={webPushInstallHint.platform} />
                    ) : (
                        <SettingsLayout.Row
                            searchId="notifications.show-as"
                            title={m.desktop_settings_extra_show_notifications_as()}
                            description={
                                effectiveDelivery === 'system'
                                    ? m.desktop_settings_notifications_system_desc()
                                    : effectiveDelivery === 'island'
                                      ? m.desktop_settings_notifications_island_desc()
                                      : m.desktop_settings_notifications_toast_desc()
                            }
                        >
                            <Box direction="row" align="center" gap="sm">
                                {effectiveDelivery === 'system' && (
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
                                                    body: m.desktop_settings_notifications_test_body(),
                                                    projectId: TEST_NOTIFICATION_ID,
                                                    chatId: TEST_NOTIFICATION_ID,
                                                })
                                                .then(
                                                    () => setTestNotificationFailed(false),
                                                    () => {
                                                        setTestNotificationFailed(true);
                                                        reportTestNotificationFailure();
                                                    }
                                                );
                                        }}
                                    >
                                        {m.desktop_settings_notifications_test()}
                                    </Button>
                                )}
                                <Select
                                    aria-label={m.desktop_settings_extra_show_notifications_as()}
                                    size="sm"
                                    items={deliveryOptions}
                                    selectedKey={effectiveDelivery}
                                    onSelectionChange={(key: unknown) => {
                                        const choice = deliveryOptions.find(option => option.id === key);
                                        if (choice) preferences.setDelivery(choice.id);
                                    }}
                                >
                                    {option => <ListBoxItem id={option.id} text={option.label} />}
                                </Select>
                            </Box>
                        </SettingsLayout.Row>
                    )}
                    <SettingsLayout.Row
                        searchId="notifications.while-working"
                        title={m.desktop_settings_extra_replies_while_agents_work()}
                        description={m.desktop_settings_extra_notify_when_a_chat_replies_while_nested_agents_or_threads_are_still_working()}
                    >
                        <Switch
                            size="sm"
                            aria-label={m.desktop_settings_extra_replies_while_agents_work()}
                            isSelected={preferences.intermediateReply}
                            onChange={value => preferences.setIntermediateReply(value)}
                        />
                    </SettingsLayout.Row>
                    {window.desktop?.platform === 'darwin' && (
                        <SystemAccessRow
                            kind="notifications"
                            statusOverride={testNotificationFailed ? 'denied' : undefined}
                        />
                    )}
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <SettingsLayout.Section
                searchId="notifications.sounds"
                title={m.desktop_settings_copy_sounds()}
                description={
                    notifications
                        ? m.desktop_settings_mobile_notification_sounds()
                        : m.desktop_settings_extra_sounds_follow_your_choices_in_notify_me_about_and_in_the_open_chat()
                }
            >
                <SettingsLayout.Card divided>
                    <SoundRow
                        searchId="notifications.completion-sound"
                        title={m.desktop_settings_extra_chat_completed()}
                        value={preferences.completionSound}
                        onSelect={value => preferences.setCompletionSound(value)}
                        preview={preview}
                    />
                    <SoundRow
                        searchId="notifications.attention-sound"
                        title={m.desktop_settings_extra_attention_needed()}
                        value={preferences.attentionSound}
                        onSelect={value => preferences.setAttentionSound(value)}
                        preview={preview}
                    />
                </SettingsLayout.Card>
            </SettingsLayout.Section>
        </SettingsLayout.Page>
    );
});

function MobileNotificationAccess({ notifications }: { notifications: MobileNotifications }) {
    const [permission, setPermission] = useState<MobileNotificationPermission>();
    const [requesting, setRequesting] = useState(false);

    useEffect(() => {
        if (requesting) return;
        let current = 0;
        const refresh = () => {
            if (document.visibilityState === 'hidden') return;
            const request = ++current;
            void notifications.getPermission().then(
                value => {
                    if (request === current) setPermission(value);
                },
                () => {
                    if (request === current) setPermission(undefined);
                }
            );
        };
        refresh();
        window.addEventListener('focus', refresh);
        document.addEventListener('visibilitychange', refresh);
        return () => {
            current++;
            window.removeEventListener('focus', refresh);
            document.removeEventListener('visibilitychange', refresh);
        };
    }, [notifications, requesting]);

    const status =
        permission === 'granted'
            ? 'allowed'
            : permission === 'denied'
              ? 'denied'
              : permission
                ? 'not-determined'
                : 'unknown';
    return (
        <SettingsLayout.Row
            searchId="notifications.show-as"
            title={<AccessTitle title={m.desktop_settings_mobile_system_notifications()} status={status} />}
            description={
                permission === 'denied'
                    ? m.desktop_settings_mobile_notification_denied()
                    : m.desktop_settings_mobile_notification_permission()
            }
        >
            {permission !== 'granted' && permission !== 'denied' && (
                <Button
                    variant="filled"
                    size="sm"
                    isPending={requesting}
                    onPress={() => {
                        setRequesting(true);
                        void notifications
                            .requestPermission()
                            .then(setPermission, () => setPermission(undefined))
                            .finally(() => {
                                setRequesting(false);
                            });
                    }}
                >
                    {m.main_allow()}
                </Button>
            )}
        </SettingsLayout.Row>
    );
}

function WebPushInstallRow({ platform }: WebPushInstallHint) {
    return (
        <SettingsLayout.Row
            searchId="notifications.show-as"
            title={m.desktop_settings_mobile_system_notifications()}
            description={
                platform === 'android'
                    ? m.desktop_settings_mobile_pwa_install_hint_android()
                    : m.desktop_settings_mobile_pwa_install_hint()
            }
        >
            <LinkButton href={MOBILE_APP_RELEASES_URL}>{m.desktop_settings_mobile_pwa_get_app()}</LinkButton>
        </SettingsLayout.Row>
    );
}

function SoundRow({
    searchId,
    title,
    value,
    onSelect,
    preview,
}: {
    searchId: string;
    title: string;
    value: string;
    onSelect: (sound: string) => void;
    preview: SoundPreview;
}) {
    return (
        <SettingsLayout.Row searchId={searchId} title={title}>
            <Select
                aria-label={m.desktop_settings_notifications_sound_label({ title })}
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
                label={
                    playing
                        ? m.desktop_settings_notifications_stop_sound({ sound: sound.label })
                        : m.desktop_settings_notifications_play_sound({ sound: sound.label })
                }
                tooltip={null}
                onPress={() => preview.toggle(sound.id)}
            />
        </RowControls>
    );
});
