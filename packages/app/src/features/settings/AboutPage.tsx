import { Button } from '@clowdy/components/Button';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { GITHUB_URL, LICENSE_URL, LICENSES_URL, RELEASES_URL } from '@clowdy/constants';
import * as m from '@clowdy/i18n/messages';
import { ArrowUpRight } from '@clowdy/icons/14';
import { Github } from '@clowdy/icons/logo';
import { useEffect, useState } from 'react';

import { LOCAL_DAEMON_ID } from '../../bridge/daemons';
import { useRootStore } from '../../stores';
import { DatabaseMaintenanceRow } from './DatabaseMaintenanceRow';

import type { ReactNode } from 'react';
import type { UpdateStatus } from '../../bridge/bridge';
import type { Transport } from '../../daemon/transport';

export function AboutPage() {
    return (
        <SettingsLayout.Page description={m.desktop_settings_extra_links_versions_maintenance_and_credits_of_clowdy()}>
            <SettingsLayout.Section title="Clowdy">
                <SettingsLayout.Card divided>
                    <SettingsLayout.Row
                        title={m.desktop_settings_copy_repository()}
                        description={m.desktop_settings_extra_source_code_issues_and_stars()}
                    >
                        <LinkButton href={GITHUB_URL} icon={<Github size={14} />}>
                            {m.desktop_settings_about_open_github()}
                        </LinkButton>
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        title={m.desktop_settings_copy_download()}
                        description={m.desktop_settings_extra_the_installers_of_the_latest_release()}
                    >
                        <LinkButton href={RELEASES_URL}>{m.desktop_settings_extra_open_releases()}</LinkButton>
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        title={m.desktop_settings_copy_license()}
                        description={m.desktop_settings_extra_clowdy_is_open_source_under_the_apache_license_2_0()}
                    >
                        <LinkButton href={LICENSE_URL}>Apache-2.0</LinkButton>
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>

            <UpdatesSection />

            <SettingsLayout.Section
                title={m.desktop_settings_copy_maintenance()}
                description={m.desktop_settings_extra_keeping_what_clowdy_stores_on_this_computer_small()}
            >
                <SettingsLayout.Card>
                    <DatabaseMaintenanceRow />
                </SettingsLayout.Card>
            </SettingsLayout.Section>

            <SettingsLayout.Section title={m.desktop_settings_copy_credits()}>
                <SettingsLayout.Card>
                    <SettingsLayout.Row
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

/** A button that opens an address in the browser. */
function LinkButton({
    href,
    icon = <ArrowUpRight />,
    children,
}: {
    href: string;
    icon?: ReactNode;
    children: ReactNode;
}) {
    return (
        <Button variant="filling" color="secondary" size="sm" href={href} target="_blank" rel="noreferrer">
            {icon}
            {children}
        </Button>
    );
}

/** What a host's daemon said about itself: not yet, its version, or that it did not answer. */
type Reading = { status: 'checking' } | { status: 'read'; version: string } | { status: 'failed' };

function UpdatesSection() {
    const { transport } = useRootStore();
    const update = useUpdateStatus();
    const reading = useDaemonReading(transport);
    const checkForUpdates = window.desktop?.checkForUpdates;
    const [checking, setChecking] = useState(false);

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
        <SettingsLayout.Section
            title={m.desktop_settings_copy_updates()}
            action={
                checkForUpdates && (
                    <Button
                        variant="filling"
                        color="secondary"
                        size="sm"
                        isPending={checking}
                        isDisabled={!update?.canCheck}
                        disabledReason={
                            update?.canCheck === false ? m.desktop_settings_about_updates_unavailable() : undefined
                        }
                        onPress={() => void check()}
                    >
                        {m.main_check_for_updates()}
                    </Button>
                )
            }
        >
            <SettingsLayout.Card divided>
                {update?.channel && window.desktop?.setReleaseChannel && (
                    <SettingsLayout.Row
                        title={m.desktop_settings_release_channel()}
                        description={m.desktop_settings_release_channel_description()}
                    >
                        <Select
                            aria-label={m.desktop_settings_release_channel()}
                            selectedKey={update.channel}
                            onSelectionChange={(key: unknown) => {
                                if (key !== 'stable' && key !== 'dev') return;
                                void window.desktop
                                    ?.setReleaseChannel?.(key)
                                    .catch(() => toast.error({ message: m.main_couldn_t_update_clowdy() }));
                            }}
                            items={[
                                { id: 'stable', label: 'Stable' },
                                { id: 'dev', label: 'Dev' },
                            ]}
                        >
                            {item => <ListBoxItem id={item.id}>{item.label}</ListBoxItem>}
                        </Select>
                    </SettingsLayout.Row>
                )}
                {update && (
                    <SettingsLayout.Row
                        title={m.desktop_settings_extra_clowdy_app()}
                        description={m.desktop_settings_extra_the_installed_app_and_its_interface()}
                    >
                        <Text variant="sm" color="secondary">
                            {appText(update)}
                        </Text>
                    </SettingsLayout.Row>
                )}
                <SettingsLayout.Row
                    title={m.desktop_settings_about_daemon()}
                    description={m.desktop_settings_extra_runs_the_agents_and_keeps_the_chats()}
                >
                    <Text variant="sm" color="secondary" role="status">
                        {readingText(reading)}
                    </Text>
                </SettingsLayout.Row>
                {update?.ready != null && (
                    <SettingsLayout.Row
                        title={m.desktop_settings_copy_update_ready()}
                        description={m.desktop_settings_extra_starts_the_next_time_clowdy_opens()}
                    >
                        <Button
                            variant="filling"
                            color="secondary"
                            size="sm"
                            onPress={() => void window.desktop?.restartToUpdate()}
                        >
                            {m.desktop_settings_about_restart()}
                        </Button>
                    </SettingsLayout.Row>
                )}
                {update?.daemonWaiting && (
                    <SettingsLayout.Row
                        title={m.desktop_settings_copy_daemon_update()}
                        description={m.desktop_settings_extra_waits_for_the_agent_runs_to_finish_restarting_now_stops_them_and_they_continue_when_you_send_a_message()}
                    >
                        <Button
                            variant="filling"
                            color="secondary"
                            size="sm"
                            onPress={() => void window.desktop?.replaceDaemon()}
                        >
                            {m.desktop_settings_about_restart_now()}
                        </Button>
                    </SettingsLayout.Row>
                )}
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
}

function appText({ shell, bundle, devRevision }: UpdateStatus): string {
    if (bundle > 0) return `${shell} (${m.desktop_settings_about_bundle({ version: bundle })})`;
    if (devRevision) return `${shell} (${m.desktop_settings_about_dev_revision({ revision: devRevision })})`;
    if (devRevision === null) return `${shell} (${m.desktop_settings_about_development_build()})`;
    return shell;
}

function readingText(reading: Reading): string {
    if (reading.status === 'checking') return `${m.desktop_settings_checking()}…`;
    if (reading.status === 'failed') return m.desktop_conversation_unavailable();
    if (/^[1-9]\d*$/.test(reading.version)) {
        return m.desktop_settings_about_bundle({ version: reading.version });
    }
    // Older and current daemons run from the checkout report this package placeholder.
    return reading.version === '0.0.1' ? m.desktop_settings_about_development_build() : reading.version;
}

/** What the app says about its updates, kept current while the page is open. Unset outside the app, or until it answers. */
function useUpdateStatus(): UpdateStatus | undefined {
    const [status, setStatus] = useState<UpdateStatus>();

    useEffect(() => {
        const desktop = window.desktop;

        if (!desktop) return;

        let current = true;
        // A change that arrives first is newer than the answer to the question asked before it.
        let pushed = false;

        desktop.getUpdateStatus().then(
            answer => current && !pushed && setStatus(answer),
            () => undefined
        );

        const stop = desktop.onUpdateStatus(next => {
            pushed = true;
            setStatus(next);
        });

        return () => {
            current = false;
            stop();
        };
    }, []);

    return status;
}

/** Reads the daemon's version when the section opens and when the daemon is replaced. */
function useDaemonReading(transport: Transport): Reading {
    const [reading, setReading] = useState<Reading>({ status: 'checking' });

    useEffect(() => {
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

    return reading;
}
