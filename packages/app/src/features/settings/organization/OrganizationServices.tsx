import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { GridList, GridListItem, RowControls } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Slot } from '@clowdy/components/Slot';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useRef, useState } from 'react';

import { LinkButton } from '../../../shared/LinkButton';
import { formatMessageTime } from '../../../shared/time';
import { useRootStore } from '../../../stores';
import { checkConnectedService, disconnectService, readConnectedServices } from '../../backends/backendActions';
import { backends as defaultBackends } from '../../backends/backendsStore';
import styles from './Organization.module.css';

import type { IntegrationConnection, IntegrationsList } from '@clowdy/protocol';

/** The services whose events can start the automations of an Organization. Nothing is shown where Cloud has none to offer. */
export const OrganizationServices = observer(function OrganizationServices({
    teamId,
    isAdmin,
}: {
    teamId: string;
    isAdmin: boolean;
}) {
    const root = useRootStore();
    const { webAuth } = root;
    const backends = root.backends ?? defaultBackends;
    const connection = (webAuth && backends.connectionOfBackend(webAuth.session.backendId)) ?? backends.activeRemote;
    const [known, setKnown] = useState<IntegrationsList>();
    const [hasFailed, setFailed] = useState(false);
    const [checking, setChecking] = useState<string>();
    const generation = useRef(0);

    const load = useCallback(async () => {
        if (!connection) return;
        const current = ++generation.current;
        try {
            const result = await readConnectedServices(backends, connection, teamId);
            if (current !== generation.current) return;
            setKnown(result);
            setFailed(false);
        } catch {
            if (current === generation.current) setFailed(true);
        }
    }, [backends, connection, teamId]);
    useEffect(() => {
        void load();
        // A service is connected in the browser, so the person comes back to something new.
        const onFocus = () => void load();
        window.addEventListener('focus', onFocus);
        return () => {
            ++generation.current;
            window.removeEventListener('focus', onFocus);
        };
    }, [load]);

    if (!connection || (!known && !hasFailed) || (known?.services.length === 0 && known.connections.length === 0))
        return null;

    const serviceOf = ({ service }: IntegrationConnection) => known?.services.find(({ id }) => id === service);
    const check = async (item: IntegrationConnection) => {
        setChecking(item.id);
        try {
            const answer = await checkConnectedService(backends, connection, teamId, item.id);
            if (answer.ok) toast.success({ title: m.org_services_works({ name: item.name }) });
            else toast.error({ title: item.name, message: answer.words?.[getLocale()] ?? answer.message });
        } catch {
            toast.error({ title: m.org_services_check_failed({ name: item.name }) });
        } finally {
            setChecking(undefined);
        }
    };
    const disconnect = (item: IntegrationConnection) =>
        openConfirmModal({
            title: m.org_services_disconnect_title({ name: item.name }),
            message: serviceOf(item)?.triggers.some(({ repository }) => repository)
                ? m.org_services_disconnect_repositories()
                : m.org_services_disconnect_message(),
            confirmLabel: m.desktop_connections_disconnect(),
            destructive: true,
            initialFocus: 'cancel',
            onConfirm: async () => {
                await disconnectService(backends, connection, teamId, item.id);
                await load();
            },
        });
    const offered = known?.services.filter(({ id }) => known.connectAt?.[id]) ?? [];
    return (
        <SettingsLayout.Section title={m.org_services_title()}>
            {hasFailed && (
                <div className={styles.state}>
                    <Text role="alert" color="danger">
                        {m.org_services_load_failed()}
                    </Text>
                    <Button variant="bordered" size="sm" onPress={() => void load()}>
                        {m.common_retry()}
                    </Button>
                </div>
            )}
            {known &&
                (known.connections.length > 0 ? (
                    <SettingsLayout.Card divided={false} className={styles.deviceCard}>
                        <GridList
                            keyboardNavigationBehavior="tab"
                            dependencies={[isAdmin, checking, known]}
                            aria-label={m.org_services_title()}
                            className={styles.deviceList}
                            items={known.connections}
                        >
                            {item => (
                                <GridListItem id={item.id} textValue={item.name}>
                                    <Slot as="div" slot="label">
                                        <SettingsLayout.Row
                                            title={
                                                <span className={styles.deviceMetadata}>
                                                    <Text variant="sm" weight="medium" truncate>
                                                        {item.name}
                                                    </Text>
                                                    <Chip size="xs">{serviceOf(item)?.name ?? item.service}</Chip>
                                                </span>
                                            }
                                            description={
                                                isAdmin && (
                                                    <Text variant="xs" color="secondary">
                                                        {item.lastEventAt === undefined
                                                            ? m.org_services_no_events()
                                                            : m.org_services_last_event({
                                                                  time: formatMessageTime(item.lastEventAt),
                                                              })}
                                                    </Text>
                                                )
                                            }
                                        >
                                            {isAdmin && (
                                                <RowControls className={styles.deviceActions}>
                                                    <Button
                                                        variant="bordered"
                                                        size="sm"
                                                        isPending={checking === item.id}
                                                        aria-label={`${m.desktop_settings_mcp_check_auth()}: ${item.name}`}
                                                        onPress={() => void check(item)}
                                                    >
                                                        {m.desktop_settings_mcp_check_auth()}
                                                    </Button>
                                                    <Button
                                                        variant="bordered"
                                                        size="sm"
                                                        aria-label={`${m.desktop_connections_disconnect()}: ${item.name}`}
                                                        onPress={() => disconnect(item)}
                                                    >
                                                        {m.desktop_connections_disconnect()}
                                                    </Button>
                                                </RowControls>
                                            )}
                                        </SettingsLayout.Row>
                                    </Slot>
                                </GridListItem>
                            )}
                        </GridList>
                    </SettingsLayout.Card>
                ) : (
                    <SettingsLayout.EmptyCard
                        label={isAdmin ? m.org_services_empty() : m.org_services_member_empty()}
                    />
                ))}
            {offered.length > 0 && (
                <SettingsLayout.ListActions>
                    {offered.map(({ id, name }) => (
                        <LinkButton key={id} href={known!.connectAt![id]}>
                            {m.org_services_connect({ service: name })}
                        </LinkButton>
                    ))}
                </SettingsLayout.ListActions>
            )}
        </SettingsLayout.Section>
    );
});
