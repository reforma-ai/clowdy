import { Button } from '@clowdy/components/Button';
import { PanelLoadingState } from '@clowdy/components/Panel';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useState } from 'react';

import { displayError } from '../../../shared/i18nDaemon';
import { useAgents, useRootStore } from '../../../stores';
import { daemonCommand, daemonRefreshAgents, useTargetTransport } from '../../../stores/daemonScope';
import { ReadFailed } from '../ReadFailed';
import { PermissionsRow } from './PermissionsRow';
import { ProviderCard } from './ProviderCard';
import styles from './ProvidersPage.module.css';
import { providerAgents } from './providerView';

/** How often the page asks for the agents while it is open; the daemon reads again only what is older than its own freshness. */
const POLL_MS = 60_000;

/** Settings > Providers: one card per provider, with its account, its usage and its settings. */
export function ProvidersPage() {
    const { agents, status, error, refresh } = useAgents();
    const root = useRootStore();
    const transport = useTargetTransport();
    const providers = providerAgents(agents);
    const custom = providers.find(agent => agent.id === 'custom' && agent.custom);
    const updatable = providers.filter(
        agent =>
            agent.enabled &&
            agent.canUpdate &&
            agent.release?.state === 'available' &&
            agent.maintenance?.state !== 'running'
    );
    const [updatingAll, setUpdatingAll] = useState(false);
    const description = m.desktop_settings_providers_description();

    /** One `agent.maintain` for each provider with a newer version; they run side by side, each as its own job, and a refusal is a toast that names the provider. */
    const updateAll = async () => {
        setUpdatingAll(true);

        const results = await Promise.all(
            updatable.map(agent =>
                daemonCommand(root, transport, { type: 'agent.maintain', id: agent.id, action: 'update' })
            )
        );

        results.forEach((result, index) => {
            if (!result.ok) toast.error({ message: `${updatable[index]!.name}: ${displayError(result.error)}` });
        });

        await daemonRefreshAgents(root, transport);
        setUpdatingAll(false);
    };

    // The daemon reads accounts and usage again when somebody asks for the agents and its last read is old, and it lets a
    // finished sign-in lapse the same way: what the app fetched an hour ago is not what the page should show.
    useEffect(() => {
        void daemonRefreshAgents(root, transport);

        // Usage moves while the page is open; a hidden window does not need it.
        const timer = setInterval(() => {
            if (!document.hidden) void daemonRefreshAgents(root, transport);
        }, POLL_MS);

        return () => clearInterval(timer);
    }, [root, transport]);

    if (status === 'loading' && agents.length === 0) {
        return (
            <SettingsLayout.Page description={description}>
                <PanelLoadingState label={m.desktop_providers_searching()} />
            </SettingsLayout.Page>
        );
    }

    if (status === 'failed' && agents.length === 0) {
        return (
            <SettingsLayout.Page description={description}>
                <ReadFailed
                    message={m.desktop_the_agents_could_not_be_loaded_error({ error })}
                    onRetry={() => void refresh()}
                />
            </SettingsLayout.Page>
        );
    }

    return (
        <SettingsLayout.Page description={description}>
            {status === 'failed' && (
                <ReadFailed
                    message={m.desktop_the_agents_could_not_be_read_again_so_what_is_shown_may_be_out_of_date_error({
                        error,
                    })}
                    onRetry={() => void refresh()}
                />
            )}
            <SettingsLayout.Section title={m.desktop_settings_copy_permissions()}>
                <SettingsLayout.Card>
                    <PermissionsRow agents={providers} isDisabled={status === 'loading'} />
                </SettingsLayout.Card>
            </SettingsLayout.Section>

            <SettingsLayout.Section
                title={m.desktop_settings_copy_provider_clis()}
                description={
                    updatable.length > 0
                        ? m.desktop_settings_provider_update_count({ count: updatable.length })
                        : m.desktop_settings_provider_cli_desc()
                }
                action={
                    updatable.length > 0 && (
                        <Button
                            variant="filled"
                            color="contrast"
                            size="sm"
                            className={styles.updateAll}
                            isPending={updatingAll}
                            onPress={() => void updateAll()}
                        >
                            {m.desktop_providers_update_all()}
                        </Button>
                    )
                }
            >
                <div className={styles.cards}>
                    {providers
                        .filter(agent => agent.id !== 'custom' || !agent.custom)
                        .map(agent => (
                            <ProviderCard key={agent.id} agent={agent} />
                        ))}
                    <ProviderCard
                        agent={
                            custom ?? {
                                id: 'custom',
                                name: 'Custom',
                                custom: true,
                                enabled: false,
                                status: 'missing',
                                launch: '',
                            }
                        }
                        unconfigured={!custom}
                    />
                </div>
            </SettingsLayout.Section>
        </SettingsLayout.Page>
    );
}
