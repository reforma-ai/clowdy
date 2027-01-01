import { Button } from '@clowdy/components/Button';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { GITHUB_URL, LICENSE_URL, LICENSES_URL, RELEASES_URL } from '@clowdy/constants';
import * as m from '@clowdy/i18n/messages';
import { Github } from '@clowdy/icons/logo';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { LOCAL_DAEMON_ID } from '../../bridge/daemons';
import { getMobilePlatformHooks } from '../../platform/mobileHooks';
import { LinkButton } from '../../shared/LinkButton';
import { useUpdateStatus } from '../../shared/useUpdateStatus';
import { useRootStore } from '../../stores';
import { devicePreferences, switchAppChannel } from '../../stores/devicePreferences';
import { MobileAppUpdateRow, useMobileAppUpdates, useMobileWebOta, WebOtaUpdateRow } from './MobileAppUpdates';

import type { ReleaseChannel } from '@clowdy/protocol';
import type { DesktopBridge, UpdateStatus } from '../../bridge/bridge';
import type { Transport } from '../../daemon/transport';

export function AboutPage() {
    return (
        <SettingsLayout.Page description={m.desktop_settings_extra_links_versions_maintenance_and_credits_of_clowdy()}>
            <SettingsLayout.Section title="Clowdy" searchId="about.clowdy">
                <SettingsLayout.Card divided>
                    <SettingsLayout.Row
                        searchId="about.repository"
                        title={m.desktop_settings_copy_repository()}
                        description={m.desktop_settings_extra_source_code_issues_and_stars()}
                    >
                        <LinkButton href={GITHUB_URL} icon={<Github size={14} aria-hidden="true" />}>
                            {m.desktop_settings_about_open_github()}
                        </LinkButton>
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        searchId="about.download"
                        title={m.desktop_settings_copy_download()}
                        description={m.desktop_settings_extra_the_installers_of_the_latest_release()}
                    >
                        <LinkButton href={RELEASES_URL}>{m.desktop_settings_extra_open_releases()}</LinkButton>
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        searchId="about.license"
                        title={m.desktop_settings_copy_license()}
                        description={m.desktop_settings_extra_clowdy_is_open_source_under_the_apache_license_2_0()}
                    >
                        <LinkButton href={LICENSE_URL}>Apache-2.0</LinkButton>
                    </SettingsLayout.Row>
                    {window.desktop?.cliInstaller && <CliInstallRow installer={window.desktop.cliInstaller} />}
                </SettingsLayout.Card>
            </SettingsLayout.Section>

            <UpdatesSection />

            <SettingsLayout.Section title={m.desktop_settings_copy_credits()} searchId="about.credits">
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        searchId="about.licenses"
                        title={m.desktop_settings_copy_open_source_licenses()}
                        description={m.desktop_settings_extra_the_libraries_fonts_and_icons_clowdy_is_built_with()}
                    >
                        <LinkButton href={LICENSES_URL}>{m.desktop_settings_extra_open_licenses()}</LinkButton>
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
        </SettingsLayout.Page>
    );
}

function CliInstallRow({ installer }: { installer: NonNullable<DesktopBridge['cliInstaller']> }) {
    const [installed, setInstalled] = useState<boolean>();
    const [installing, setInstalling] = useState(false);

    useEffect(() => {
        let active = true;
        void installer.installed().then(
            value => active && setInstalled(value),
            () => active && setInstalled(false)
        );
        return () => {
            active = false;
        };
    }, [installer]);

    async function install() {
        setInstalling(true);
        try {
            await installer.install();
            setInstalled(true);
        } catch {
            toast.error({ message: m.desktop_cli_install_failed() });
        } finally {
            setInstalling(false);
        }
    }

    return (
        <SettingsLayout.Row
            searchId="about.cli"
            title={m.desktop_cli_title()}
            description={installed ? m.desktop_cli_installed_description() : m.desktop_cli_description()}
        >
            {installed ? (
                <Text variant="sm" color="secondary">
                    {m.desktop_cli_installed()}
                </Text>
            ) : (
                <Button size="sm" isPending={installed === undefined || installing} onPress={() => void install()}>
                    {m.desktop_cli_install()}
                </Button>
            )}
        </SettingsLayout.Row>
    );
}

/** What a host's daemon said about itself: not yet, its version, or that it did not answer. */
type Reading = { status: 'checking' } | { status: 'read'; version: string } | { status: 'failed' };

const UpdatesSection = observer(function UpdatesSection() {
    const root = useRootStore();
    const transport = root.computer;
    const update = useUpdateStatus();
    const reading = useDaemonReading(root.isWebPage ? undefined : transport);
    const checkForUpdates = window.desktop?.checkForUpdates;
    const [checking, setChecking] = useState(false);
    const mobile = useMobileAppUpdates();
    const mobileVersion = useMobileAppVersion();
    const webOta = useMobileWebOta();
    const installedVersion = update
        ? appText(update)
        : webOta?.shellVersion
          ? // An Android update is named by the version of its APK, so that is the one to compare with.
            appText({ shell: mobile?.installedVersion ?? webOta.shellVersion, bundle: webOta.activeVersion ?? 0 })
          : (mobileVersion ?? mobile?.installedVersion);
    const hasDesktopChannel = Boolean(update?.channel && window.desktop?.setReleaseChannel);
    const hasManagedSession = root.ownSessions.some(session => !(window.desktop && session === root.primarySession));
    /** The bundles of this phone follow the channel too, also without an account or a server. */
    const channelOta = webOta?.canSelectDev ? webOta : undefined;
    const showReleaseChannel =
        hasDesktopChannel || Boolean(channelOta) || devicePreferences.isShared || hasManagedSession;
    const selectedChannel: ReleaseChannel =
        (hasDesktopChannel ? update?.channel : channelOta?.channel) ??
        devicePreferences.values.releaseChannel ??
        'stable';

    /** The account hears of it first: the app answers once it has also looked for an update, which may take long or fail offline. */
    function chooseChannel(channel: ReleaseChannel) {
        if (hasDesktopChannel && window.desktop) {
            devicePreferences.choose('releaseChannel', channel, root.sessionForTransport(transport));
            void switchAppChannel(window.desktop, channel).catch(() =>
                toast.error({ message: m.main_couldn_t_update_clowdy() })
            );
            return;
        }
        // The phone first: the account's choice then finds it on that channel already.
        void Promise.all([
            channelOta?.setChannel(channel),
            devicePreferences.chooseForAll(root, 'releaseChannel', channel),
        ]).catch(() => toast.error({ message: m.main_couldn_t_update_clowdy() }));
    }

    async function check() {
        if (!checkForUpdates || !update?.canCheck || checking) return;
        setChecking(true);
        try {
            await checkForUpdates();
        } catch {
            toast.error({ message: m.main_couldn_t_update_clowdy() });
        } finally {
            setChecking(false);
        }
    }

    return (
        <SettingsLayout.Section searchId="about.updates" title={m.desktop_settings_copy_updates()}>
            <SettingsLayout.Card divided>
                {showReleaseChannel && (
                    <SettingsLayout.Row
                        searchId="about.release-channel"
                        title={m.desktop_settings_release_channel()}
                        description={
                            devicePreferences.isShared || !hasDesktopChannel
                                ? m.desktop_settings_release_channel_shared_description()
                                : m.desktop_settings_release_channel_description()
                        }
                    >
                        <Select
                            aria-label={m.desktop_settings_release_channel()}
                            size="sm"
                            selectedKey={selectedChannel}
                            onSelectionChange={(key: unknown) => {
                                if (key === 'stable' || key === 'dev') chooseChannel(key);
                            }}
                            items={[
                                { id: 'stable', label: 'Stable' },
                                { id: 'dev', label: 'Canary' },
                            ]}
                        >
                            {item => <ListBoxItem id={item.id}>{item.label}</ListBoxItem>}
                        </Select>
                    </SettingsLayout.Row>
                )}
                {installedVersion && (
                    <SettingsLayout.Row
                        title={m.desktop_settings_extra_clowdy_app()}
                        description={m.desktop_settings_extra_the_installed_app_and_its_interface()}
                    >
                        <Text variant="sm" color="secondary">
                            {installedVersion}
                        </Text>
                        {/* An update that is ready has its own row and button, and there is nothing to look for. */}
                        {checkForUpdates && update && update.ready == null && (
                            <Button
                                size="sm"
                                isPending={checking}
                                isDisabled={!update.canCheck}
                                disabledReason={
                                    update.canCheck ? undefined : m.desktop_settings_about_updates_unavailable()
                                }
                                onPress={() => void check()}
                            >
                                {m.main_check_for_updates()}
                            </Button>
                        )}
                    </SettingsLayout.Row>
                )}
                {reading && (
                    <SettingsLayout.Row
                        title={m.desktop_settings_about_daemon()}
                        description={m.desktop_settings_extra_runs_the_agents_and_keeps_the_chats()}
                    >
                        <Text variant="sm" color="secondary" role="status">
                            {readingText(reading)}
                        </Text>
                    </SettingsLayout.Row>
                )}
                {webOta ? (
                    <WebOtaUpdateRow webOta={webOta} app={mobile} />
                ) : (
                    mobile && <MobileAppUpdateRow updates={mobile} />
                )}
                {update?.ready != null && (
                    <SettingsLayout.Row
                        title={m.desktop_settings_copy_update_ready()}
                        description={m.desktop_settings_extra_starts_the_next_time_clowdy_opens()}
                    >
                        <Button size="sm" onPress={() => void window.desktop?.restartToUpdate()}>
                            {m.desktop_settings_about_restart()}
                        </Button>
                    </SettingsLayout.Row>
                )}
                {update?.daemonWaiting && (
                    <SettingsLayout.Row
                        title={m.desktop_settings_copy_daemon_update()}
                        description={m.desktop_settings_extra_waits_for_the_agent_runs_to_finish_restarting_now_stops_them_and_they_continue_when_you_send_a_message()}
                    >
                        <Button size="sm" onPress={() => void window.desktop?.replaceDaemon()}>
                            {m.desktop_settings_about_restart_now()}
                        </Button>
                    </SettingsLayout.Row>
                )}
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
});

function useMobileAppVersion(): string | undefined {
    const { getAppVersion } = getMobilePlatformHooks();
    const [version, setVersion] = useState<string>();

    useEffect(() => {
        if (!getAppVersion) return;
        let disposed = false;
        void getAppVersion().then(
            value => !disposed && setVersion(value),
            () => undefined
        );
        return () => {
            disposed = true;
        };
    }, [getAppVersion]);

    return version;
}

function appText({ shell, bundle, devRevision }: Pick<UpdateStatus, 'shell' | 'bundle' | 'devRevision'>): string {
    if (bundle > 0) return `${shell} (${m.desktop_settings_about_bundle({ version: bundle })})`;
    if (devRevision) return `${shell} (${m.desktop_settings_about_dev_revision({ revision: devRevision })})`;
    if (devRevision === null) return `${shell} (${m.desktop_settings_about_development_build()})`;
    return shell;
}

function readingText(reading: Reading): string {
    if (reading.status === 'checking') return m.desktop_settings_about_reading_version();
    if (reading.status === 'failed') return m.desktop_conversation_unavailable();
    if (/^[1-9]\d*$/.test(reading.version)) {
        return m.desktop_settings_about_bundle({ version: reading.version });
    }
    // Older and current daemons run from the checkout report this package placeholder.
    return reading.version === '0.0.1' ? m.desktop_settings_about_development_build() : reading.version;
}

/** Reads the daemon's version when the section opens and when the daemon is replaced. */
function useDaemonReading(transport: Transport | undefined): Reading | undefined {
    const [reading, setReading] = useState<Reading>({ status: 'checking' });

    useEffect(() => {
        if (!transport) return;
        let request: AbortController | undefined;
        const read = () => {
            request?.abort();
            const { signal } = (request = new AbortController());
            setReading({ status: 'checking' });
            transport.getHealth(signal).then(
                ({ version }) => !signal.aborted && setReading({ status: 'read', version }),
                () => !signal.aborted && setReading({ status: 'failed' })
            );
        };
        const stop = window.desktop?.onDaemonChange?.(({ daemonId }) => {
            if (daemonId === undefined || daemonId === LOCAL_DAEMON_ID) read();
        });
        read();

        return () => {
            stop?.();
            request?.abort();
        };
    }, [transport]);

    return transport ? reading : undefined;
}
