import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { GridList, GridListItem, RowControls } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Slot } from '@clowdy/components/Slot';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Trash } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useRef, useState } from 'react';

import { useRootStore } from '../../../stores';
import {
    createOrganizationMcpServer,
    deleteOrganizationMcpServer,
    listOrganizationMcpServers,
    setAccountMcpPreference,
    setResourceAccess,
    updateOrganizationMcpServer,
} from '../../backends/backendActions';
import { backends as defaultBackends } from '../../backends/backendsStore';
import { reasonOf } from '../../remote/remoteActions';
import { openOrganizationMcpDialog } from '../mcp/OrganizationMcpDialog';
import { formatCommandLine } from '../providers/commandLine';
import styles from './Organization.module.css';
import { openResourceAccessDialog, resourceAccessSummary } from './ResourceAccessDialog';

import type { BackendMcpServer } from '@clowdy/protocol';
import type { ResourceAccessMembers } from './ResourceAccessDialog';

export const OrganizationMcpServers = observer(function OrganizationMcpServers({
    teamId,
    organizationName,
    isAdmin,
    spaces,
}: {
    teamId: string;
    organizationName: string;
    isAdmin: boolean;
    spaces: readonly { id: string; name: string }[];
}) {
    const root = useRootStore();
    const { webAuth } = root;
    const backends = root.backends ?? defaultBackends;
    const connection = (webAuth && backends.connectionOfBackend(webAuth.session.backendId)) ?? backends.activeRemote;
    const [servers, setServers] = useState<BackendMcpServer[]>();
    const [error, setError] = useState('');
    const [pending, setPending] = useState<string>();
    const generation = useRef(0);
    const load = useCallback(async () => {
        const current = ++generation.current;
        if (!connection) {
            setServers(undefined);
            setError(m.org_mcp_load_failed());
            return;
        }
        try {
            const result = await listOrganizationMcpServers(backends, connection, teamId);
            if (current !== generation.current) return;
            setServers(result);
            setError('');
        } catch {
            if (current === generation.current) setError(m.org_mcp_load_failed());
        }
    }, [backends, connection, teamId]);
    useEffect(() => {
        setServers(undefined);
        setPending(undefined);
        void load();
        return () => {
            ++generation.current;
        };
    }, [load]);
    const loadMembers = useCallback(() => {
        if (!connection) return Promise.reject(new Error(m.org_mcp_load_failed()));
        return backends.request<ResourceAccessMembers>(
            connection.id,
            'GET',
            `/v1/members?teamId=${encodeURIComponent(teamId)}`
        );
    }, [backends, connection, teamId]);
    const edit = (server?: BackendMcpServer) => {
        if (!connection || !isAdmin) return;
        openOrganizationMcpDialog({
            server,
            teamId,
            organizationName,
            spaces: [...spaces],
            loadMembers,
            onSave: async input => {
                if (server) await updateOrganizationMcpServer(backends, connection, teamId, server.id, input);
                else await createOrganizationMcpServer(backends, connection, teamId, input);
                await load();
            },
        });
    };
    const access = (server: BackendMcpServer) => {
        if (!connection || !isAdmin) return;
        openResourceAccessDialog({
            teamId,
            organizationName,
            resourceTitle: server.name,
            resourceType: 'mcp',
            resourceId: server.id,
            initialMode: server.access.mode,
            initialUserIds: server.access.userIds,
            hideOwnerMode: true,
            loadMembers,
            onSave: async input => {
                await setResourceAccess(backends, connection, teamId, 'mcp', server.id, input);
                await load();
            },
        });
    };
    const remove = (server: BackendMcpServer) => {
        if (!connection || !isAdmin) return;
        openConfirmModal({
            title: m.desktop_settings_mcp_remove_confirm({ name: server.name }),
            message: m.org_mcp_remove_description(),
            confirmLabel: m.common_remove(),
            destructive: true,
            initialFocus: 'cancel',
            onConfirm: async () => {
                await deleteOrganizationMcpServer(backends, connection, teamId, server.id);
                await load();
            },
        });
    };
    const toggle = async (server: BackendMcpServer, enabled: boolean) => {
        if (!connection || pending) return;
        setPending(server.id);
        const current = generation.current;
        try {
            await setAccountMcpPreference(backends, connection, teamId, server.id, enabled);
            if (current !== generation.current) return;
            setServers(items =>
                items?.map(item => (item.id === server.id ? { ...item, accountEnabled: enabled } : item))
            );
        } catch (cause) {
            if (current === generation.current) setError(reasonOf(cause));
        } finally {
            if (current === generation.current) setPending(undefined);
        }
    };
    const add =
        isAdmin && connection ? (
            <Button variant="filled" color="contrast" size="sm" onPress={() => edit()}>
                {m.desktop_settings_mcp_add()}
            </Button>
        ) : undefined;
    const visible = servers?.filter(server => isAdmin || server.canUse);
    return (
        <SettingsLayout.Section title={m.org_mcp_title()}>
            {error && (
                <div className={styles.state}>
                    <Text role="alert" color="danger">
                        {error}
                    </Text>
                    <Button variant="bordered" size="sm" onPress={() => void load()}>
                        {m.common_retry()}
                    </Button>
                </div>
            )}
            {visible?.length ? (
                <SettingsLayout.Card divided={false} className={styles.deviceCard}>
                    <GridList
                        keyboardNavigationBehavior="tab"
                        dependencies={[pending, isAdmin, spaces]}
                        aria-label={m.org_mcp_title()}
                        className={styles.deviceList}
                        items={visible}
                    >
                        {server => (
                            <GridListItem id={server.id} textValue={server.name}>
                                <Slot as="div" slot="label">
                                    <SettingsLayout.Row
                                        title={
                                            <span className={styles.deviceMetadata}>
                                                <Text variant="sm" weight="medium" truncate>
                                                    {server.name}
                                                </Text>
                                                <Chip size="xs">
                                                    {server.spaceId
                                                        ? (spaces.find(space => space.id === server.spaceId)?.name ??
                                                          server.spaceId)
                                                        : m.org_mcp_all_spaces_label()}
                                                </Chip>
                                                {isAdmin && (
                                                    <Chip size="xs">
                                                        {resourceAccessSummary(
                                                            server.access.mode,
                                                            server.access.userIds
                                                        )}
                                                    </Chip>
                                                )}
                                                {server.hasBearerToken && (
                                                    <Chip size="xs">{m.desktop_settings_mcp_auth_badge()}</Chip>
                                                )}
                                                {!server.enabled && (
                                                    <Chip size="xs" tone="warning">
                                                        {m.desktop_settings_copy_disabled()}
                                                    </Chip>
                                                )}
                                            </span>
                                        }
                                        description={
                                            <Text as="span" variant="xs" color="secondary" truncate>
                                                {server.transport === 'http'
                                                    ? server.url
                                                    : formatCommandLine(server.command ?? '', server.args ?? [])}
                                            </Text>
                                        }
                                    >
                                        <RowControls className={styles.deviceActions}>
                                            {server.canUse && (
                                                <Switch
                                                    aria-label={`${m.org_mcp_use_account()}: ${server.name}`}
                                                    isSelected={server.accountEnabled}
                                                    isDisabled={Boolean(pending)}
                                                    onChange={enabled => void toggle(server, enabled)}
                                                >
                                                    {m.org_mcp_use_account()}
                                                </Switch>
                                            )}
                                            {isAdmin && (
                                                <>
                                                    <Button variant="bordered" size="sm" onPress={() => access(server)}>
                                                        {m.org_devices_access()}
                                                    </Button>
                                                    <Button variant="bordered" size="sm" onPress={() => edit(server)}>
                                                        {m.desktop_settings_copy_edit()}
                                                    </Button>
                                                    <Button
                                                        variant="filling"
                                                        color="danger"
                                                        size="sm"
                                                        iconOnly
                                                        tooltip={m.common_remove()}
                                                        aria-label={m.desktop_remove_named_action({
                                                            name: server.name,
                                                        })}
                                                        onPress={() => remove(server)}
                                                    >
                                                        <Trash aria-hidden />
                                                    </Button>
                                                </>
                                            )}
                                        </RowControls>
                                    </SettingsLayout.Row>
                                </Slot>
                            </GridListItem>
                        )}
                    </GridList>
                </SettingsLayout.Card>
            ) : visible ? (
                <SettingsLayout.EmptyCard label={isAdmin ? m.org_mcp_empty() : m.org_mcp_member_empty()} />
            ) : (
                !error && (
                    <Text role="status" color="secondary">
                        {m.common_loading()}
                    </Text>
                )
            )}
            {add && <SettingsLayout.ListActions>{add}</SettingsLayout.ListActions>}
        </SettingsLayout.Section>
    );
});
