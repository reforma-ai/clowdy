import { Alert, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { GridList, ListBoxItem } from '@clowdy/components/List';
import { openConfirmModal, openFormDialog } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { ShimmerBlock } from '@clowdy/components/Shimmer';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { AttentionTriangle, Folder, Globe, Plus } from '@clowdy/icons/14';
import { folderNames } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';

import { OrganizationIcon } from '../../../shared/OrganizationIcon';
import { PathText } from '../../../shared/PathText';
import { ProjectIcon } from '../../../shared/ProjectIcon';
import { useRootStore } from '../../../stores';
import { daemonProjects, useTargetTransport } from '../../../stores/daemonScope';
import {
    createOrganizationMcpServer,
    deleteOrganizationMcpServer,
    setAccountMcpPreference,
    setResourceAccess,
    updateOrganizationMcpServer,
} from '../../backends/backendActions';
import { backends as defaultBackends } from '../../backends/backendsStore';
import { canOpenPaths, chosenPrograms, openEffects, useOpenApps } from '../../openWith/openApps';
import {
    openResourceAccessDialog,
    type ResourceAccessMembers,
    resourceAccessSummary,
} from '../organization/ResourceAccessDialog';
import { ReadFailed } from '../ReadFailed';
import { ConfigPathLink } from './ConfigPathLink';
import { McpProviderConfigRow } from './McpProviderConfigRow';
import styles from './McpSection.module.css';
import { McpServerForm } from './McpServerDialog';
import { McpServerRow } from './McpServerRow';
import { OrganizationMcpDialog } from './OrganizationMcpDialog';
import { useMcp, useOrganizationMcp } from './useMcp';

import type { BackendMcpServer, McpProviderConfig, McpServerEntry, Project } from '@clowdy/protocol';

export const McpSection = observer(function McpSection() {
    const root = useRootStore();
    const transport = useTargetTransport();
    const projects = daemonProjects(root, transport);
    const [selected, setSelected] = useState('global');
    const [openingKey, setOpeningKey] = useState<string>();
    const {
        scope,
        pending,
        authPending,
        reload,
        upsert,
        toggle,
        remove,
        probe,
        signIn,
        signOut,
        ensureProviderConfig,
    } = useMcp(projects);
    const openApps = useOpenApps();
    const chosen = chosenPrograms(openApps);
    const canOpen = canOpenPaths() && Boolean(chosen.editor ?? chosen.fileManager);

    const project = projects.find(item => item.id === selected);
    const selectedId = project?.id ?? '';
    const active = scope(selectedId);
    const backends = root.backends ?? defaultBackends;
    const organizations = root.organizations.filter(item => !item.personal);
    const selectedOrg = organizations.find(item => `org:${item.id}` === selected);
    const session = root.sessionForTransport(transport);
    const link = project && session && root.spaceLinksOf(session).find(item => item.projectId === project.id);
    const backendId =
        (selectedOrg && root.connectionOfOrganization(selectedOrg.id)?.backendId) ||
        link?.backendId ||
        root.webAuth?.session.backendId ||
        backends.activeRemote?.backendId;
    const teamId = link && root.organizationIdOfSpace(link);
    const organization = selectedOrg ?? organizations.find(item => item.id === teamId);
    const shared = useOrganizationMcp(organization?.id, backendId ?? undefined);
    const canManage = organization?.role === 'admin';
    const [sharedPending, setSharedPending] = useState<ReadonlySet<string>>(new Set());
    const refreshShared = () => {
        shared.reload();
        reload();
    };
    const loadMembers = () =>
        shared.backends.request<ResourceAccessMembers>(
            shared.connection!.id,
            'GET',
            `/v1/members?teamId=${encodeURIComponent(organization!.id)}`
        );
    const backendServer = (server: McpServerEntry) => shared.servers?.find(item => item.id === server.shared?.serverId);
    const mergedEntry = (server: BackendMcpServer): McpServerEntry => {
        const daemon =
            active.status === 'ready'
                ? active.catalog.servers.find(
                      item => item.shared?.serverId === server.id && item.shared.backendId === backendId
                  )
                : undefined;
        return {
            ...daemon,
            id: daemon?.id ?? server.id,
            name: server.name,
            transport: server.transport,
            enabled: server.accountEnabled && server.enabled,
            url: server.url,
            command: server.command,
            args: server.args,
            scope: 'project',
            projectId: project?.id,
            shared: {
                backendId: backendId!,
                teamId: server.teamId,
                teamName: organization?.name,
                spaceId: server.spaceId,
                serverId: server.id,
                level: server.spaceId ? 'space' : 'organization',
                canManage: server.canManage,
                accountEnabled: server.accountEnabled,
                hasBearerToken: server.hasBearerToken,
                headerNames: server.headerNames,
                envKeys: server.envKeys,
                access: server.access,
            },
        };
    };
    const localServers = active.status === 'ready' ? active.catalog.servers : [];
    const ownShared =
        shared.servers?.filter(server => (selectedOrg ? server.spaceId === null : server.spaceId === link?.spaceId)) ??
        [];
    const servers = selectedOrg
        ? ownShared.map(mergedEntry)
        : [
              ...localServers.filter(
                  server =>
                      !server.shared ||
                      (server.shared.level !== 'organization' &&
                          !ownShared.some(item => item.id === server.shared?.serverId))
              ),
              ...ownShared.map(mergedEntry),
          ];
    const inherited =
        project && organization
            ? shared.servers
                ? shared.servers.filter(server => server.spaceId === null).map(mergedEntry)
                : localServers.filter(server => server.shared?.level === 'organization')
            : [];
    const runShared = async (id: string, action: () => Promise<unknown>) => {
        setSharedPending(ids => new Set(ids).add(id));
        try {
            await action();
            refreshShared();
        } catch (error) {
            toast.error({ message: error instanceof Error ? error.message : String(error) });
        } finally {
            setSharedPending(ids => {
                const next = new Set(ids);
                next.delete(id);
                return next;
            });
        }
    };

    const countOf = (id: string) => {
        const state = scope(id);
        return state.status === 'ready' ? state.catalog.servers.length : undefined;
    };

    const options = [
        {
            id: 'global',
            name: m.desktop_settings_mcp_global(),
            count: countOf(''),
            project: undefined,
            organization: undefined,
        },
        ...organizations.map(item => ({
            id: `org:${item.id}`,
            name: item.name,
            count: undefined,
            project: undefined,
            organization: item,
        })),
        ...projects.map(item => ({
            id: item.id,
            name: item.name,
            count: countOf(item.id),
            project: item,
            organization: undefined,
        })),
    ];

    const openServerDialog = (server?: McpServerEntry, shareByDefault = false) => {
        if (organization && shared.connection && (selectedOrg || server?.shared || canManage)) {
            const saved = server && backendServer(server);
            if (server?.shared && !saved) return;
            openFormDialog({
                width: 480,
                component: (
                    <OrganizationMcpDialog
                        teamId={organization.id}
                        shareByDefault={shareByDefault}
                        organizationName={organization.name}
                        server={saved}
                        localServer={server?.shared ? undefined : server}
                        spaceId={selectedOrg || server?.shared?.level === 'organization' ? null : link?.spaceId}
                        loadMembers={loadMembers}
                        onSaveLocal={selectedOrg || saved ? undefined : input => upsert(project?.id, input)}
                        onSave={async input => {
                            if (saved)
                                await updateOrganizationMcpServer(
                                    shared.backends,
                                    shared.connection!,
                                    organization.id,
                                    saved.id,
                                    input
                                );
                            else {
                                const created = await createOrganizationMcpServer(
                                    shared.backends,
                                    shared.connection!,
                                    organization.id,
                                    input
                                );
                                if (server && project) {
                                    try {
                                        const result = await root.commandFor(transport, {
                                            type: 'mcp.remove',
                                            id: server.id,
                                            projectId: project.id,
                                        });
                                        if (!result.ok) throw new Error(String(result.error));
                                    } catch (error) {
                                        await deleteOrganizationMcpServer(
                                            shared.backends,
                                            shared.connection!,
                                            organization.id,
                                            created.id
                                        );
                                        throw error;
                                    }
                                }
                            }
                            refreshShared();
                        }}
                    />
                ),
            });
            return;
        }
        openFormDialog({
            width: 480,
            component: (
                <McpServerForm
                    server={server}
                    projectName={project?.name}
                    onSave={input => upsert(project?.id, input)}
                />
            ),
        });
    };

    const openPath = (path: string) => {
        const target = chosen.editor
            ? { kind: 'editor' as const, app: chosen.editor }
            : chosen.fileManager
              ? { kind: 'fileManager' as const, app: chosen.fileManager }
              : undefined;
        if (target) {
            openEffects.openPath(path, target.kind, target.app);
        } else {
            openEffects.copy(path);
        }
    };

    const openProviderConfig = async (config: McpProviderConfig) => {
        const key = `${config.providerId}:${config.folderId ?? 'global'}`;
        if (openingKey === key) return;
        setOpeningKey(key);
        try {
            openPath(await ensureProviderConfig(config, project?.id));
        } catch (error) {
            toast.error({
                message: error instanceof Error ? error.message : m.desktop_settings_mcp_open_provider_failed(),
            });
        } finally {
            setOpeningKey(current => (current === key ? undefined : current));
        }
    };

    const openClowdyConfig = async () => {
        const key = 'clowdy:global';
        if (openingKey === key) return;
        setOpeningKey(key);
        try {
            const { path } = await transport.createMcpProviderConfig({ providerId: 'clowdy' });
            openPath(path);
        } catch (error) {
            toast.error({
                message: error instanceof Error ? error.message : m.desktop_settings_mcp_open_file_failed(),
            });
        } finally {
            setOpeningKey(current => (current === key ? undefined : current));
        }
    };

    const warnings = active.status === 'ready' ? active.catalog.warnings : [];
    const configGroups = active.status === 'ready' ? groupProviderConfigs(active.catalog.providerConfigs, project) : [];
    const groupByFolder = Boolean(project && project.folders.length > 1) || configGroups.length > 1;

    const confirmRemove = (server: McpServerEntry) => {
        if (server.shared && organization && shared.connection) {
            openConfirmModal({
                title: m.desktop_settings_mcp_remove_confirm({ name: server.name }),
                message: m.org_mcp_remove_description(),
                confirmLabel: m.common_remove(),
                destructive: true,
                initialFocus: 'cancel',
                onConfirm: async () => {
                    await deleteOrganizationMcpServer(
                        shared.backends,
                        shared.connection!,
                        organization.id,
                        server.shared!.serverId
                    );
                    refreshShared();
                },
            });
            return;
        }
        openConfirmModal({
            title: m.desktop_settings_mcp_remove_confirm({ name: server.name }),
            message: project
                ? m.desktop_settings_mcp_remove_project_desc({ name: project.name })
                : m.desktop_settings_mcp_remove_global_desc(),
            confirmLabel: m.common_remove(),
            destructive: true,
            initialFocus: 'cancel',
            onConfirm: () => remove(server.id, project?.id),
        });
    };

    const error = (message: string) => (
        <ReadFailed message={m.desktop_settings_mcp_config_failed({ detail: message })} onRetry={reload} />
    );

    const renderServer = (server: McpServerEntry) => {
        const saved = backendServer(server);
        const manageable = server.shared ? Boolean(server.shared.canManage && saved) : true;
        const daemonServer = localServers.find(item => item.id === server.id);
        const oauth = Boolean(!selectedOrg && daemonServer && window.desktop?.mcpOAuth && server.transport === 'http');
        return (
            <McpServerRow
                key={server.id}
                server={server}
                isPending={pending.has(server.id) || sharedPending.has(server.id)}
                isAuthPending={authPending.has(server.id)}
                canOpen={canOpen}
                canUse={saved?.canUse ?? true}
                onToggle={enabled =>
                    server.shared && shared.connection && organization
                        ? void runShared(server.id, () =>
                              setAccountMcpPreference(
                                  shared.backends,
                                  shared.connection!,
                                  organization.id,
                                  server.shared!.serverId,
                                  enabled
                              )
                          )
                        : void toggle(server.id, project?.id, enabled)
                }
                onEdit={manageable ? () => openServerDialog(server) : undefined}
                onRemove={manageable ? () => confirmRemove(server) : undefined}
                onShare={
                    !server.shared && !server.sourceFile && canManage && link
                        ? () => openServerDialog(server, true)
                        : undefined
                }
                onAccess={
                    server.shared && manageable && saved
                        ? () =>
                              openResourceAccessDialog({
                                  teamId: organization!.id,
                                  organizationName: organization!.name,
                                  resourceTitle: server.name,
                                  resourceType: 'mcp',
                                  resourceId: saved.id,
                                  initialMode: saved.access.mode,
                                  initialUserIds: saved.access.userIds,
                                  hideOwnerMode: true,
                                  loadMembers,
                                  onSave: async input => {
                                      await setResourceAccess(
                                          shared.backends,
                                          shared.connection!,
                                          organization!.id,
                                          'mcp',
                                          saved.id,
                                          input
                                      );
                                      refreshShared();
                                  },
                              })
                        : undefined
                }
                sharedLabel={
                    !selectedOrg && server.shared
                        ? m.org_mcp_shared_with({ organization: organization?.name ?? server.shared.teamName ?? '' })
                        : undefined
                }
                accessLabel={
                    server.shared?.canManage && server.shared.access
                        ? resourceAccessSummary(server.shared.access.mode, server.shared.access.userIds)
                        : undefined
                }
                onSignIn={oauth ? () => void signIn(server, project?.id) : undefined}
                onSignOut={oauth ? () => void signOut(server, project?.id) : undefined}
                onProbe={oauth ? () => void probe(server, project?.id) : undefined}
                onOpenSource={server.sourceFile ? () => openPath(server.sourceFile!) : undefined}
            />
        );
    };

    const addServer = (!selectedOrg || canManage) && (
        <Button color="contrast" size="sm" onPress={() => openServerDialog()}>
            <Plus aria-hidden="true" /> {m.desktop_settings_mcp_add()}
        </Button>
    );

    return (
        <SettingsLayout.Page
            description={m.desktop_settings_extra_mcp_servers_give_agents_external_tools_and_integrations()}
        >
            {warnings.length > 0 && (
                <Alert color="warning" role="status">
                    <AlertIcon>
                        <AttentionTriangle />
                    </AlertIcon>
                    <AlertDescription>
                        <ul className={styles.warnings}>
                            {warnings.map(warning => (
                                <li key={warning}>{warning}</li>
                            ))}
                        </ul>
                    </AlertDescription>
                </Alert>
            )}

            <SettingsLayout.Section
                searchId="mcp.servers"
                title={m.desktop_settings_copy_clowdy_mcp_servers()}
                action={
                    <Select
                        aria-label={m.desktop_settings_copy_mcp_scope()}
                        size="sm"
                        icon={
                            selectedOrg ? (
                                <OrganizationIcon organization={selectedOrg} connectionId={shared.connection?.id} />
                            ) : project ? (
                                <ProjectIcon project={project} />
                            ) : (
                                <Globe />
                            )
                        }
                        items={options}
                        selectedKey={selectedOrg ? selected : selectedId || 'global'}
                        onSelectionChange={(key: unknown) => typeof key === 'string' && setSelected(key)}
                    >
                        {item => (
                            <ListBoxItem
                                id={item.id}
                                text={`${item.name}${item.count === undefined ? '' : ` (${item.count})`}`}
                                icon={
                                    item.organization ? (
                                        <OrganizationIcon
                                            organization={item.organization}
                                            connectionId={shared.connection?.id}
                                        />
                                    ) : item.project ? (
                                        <ProjectIcon project={item.project} />
                                    ) : (
                                        <Globe />
                                    )
                                }
                            />
                        )}
                    </Select>
                }
                description={
                    !selectedOrg && active.status === 'ready' && active.catalog.configPath ? (
                        <ConfigPathLink
                            path={active.catalog.configPath}
                            label={
                                canOpen
                                    ? m.desktop_settings_mcp_open_global_config()
                                    : m.desktop_settings_mcp_copy_global_config_path()
                            }
                            isPending={openingKey === 'clowdy:global'}
                            onPress={() => void openClowdyConfig()}
                        />
                    ) : undefined
                }
            >
                {selectedOrg && shared.error ? (
                    <ReadFailed message={shared.error} onRetry={shared.reload} />
                ) : selectedOrg && !shared.servers ? (
                    <McpSkeleton />
                ) : !selectedOrg && active.status === 'loading' ? (
                    <McpSkeleton />
                ) : !selectedOrg && active.status === 'failed' ? (
                    error(active.message)
                ) : servers.length > 0 ? (
                    <>
                        <SettingsLayout.Card>
                            <GridList
                                keyboardNavigationBehavior="tab"
                                aria-label={m.desktop_settings_copy_clowdy_mcp_servers()}
                                className={styles.serverList}
                            >
                                {servers.map(renderServer)}
                            </GridList>
                        </SettingsLayout.Card>
                        {addServer && <SettingsLayout.ListActions>{addServer}</SettingsLayout.ListActions>}
                    </>
                ) : (
                    <SettingsLayout.EmptyCard
                        label={
                            selectedOrg
                                ? canManage
                                    ? m.org_mcp_empty()
                                    : m.org_mcp_member_empty()
                                : project
                                  ? m.desktop_settings_mcp_project_empty({ name: project.name })
                                  : m.desktop_settings_mcp_global_empty()
                        }
                        action={addServer}
                    />
                )}
                {!selectedOrg && shared.error && <ReadFailed message={shared.error} onRetry={shared.reload} />}
            </SettingsLayout.Section>

            {inherited.length > 0 && (
                <SettingsLayout.Section title={m.org_mcp_inherited({ organization: organization!.name })}>
                    <SettingsLayout.Card>
                        <GridList
                            keyboardNavigationBehavior="tab"
                            aria-label={m.org_mcp_inherited({ organization: organization!.name })}
                            className={styles.serverList}
                        >
                            {inherited.map(renderServer)}
                        </GridList>
                    </SettingsLayout.Card>
                </SettingsLayout.Section>
            )}
            {!selectedOrg && (
                <SettingsLayout.Section
                    searchId="mcp.configs"
                    title={m.desktop_settings_copy_provider_config_files()}
                    description={
                        project
                            ? m.desktop_settings_mcp_provider_project_desc({ name: project.name })
                            : m.desktop_settings_mcp_provider_global_desc()
                    }
                >
                    {active.status === 'loading' ? (
                        <McpSkeleton />
                    ) : active.status === 'failed' ? (
                        error(active.message)
                    ) : configGroups.length > 0 ? (
                        groupByFolder ? (
                            configGroups.map(group => (
                                <SettingsLayout.Card
                                    as="ul"
                                    divided
                                    aria-label={group.name}
                                    className={styles.folderCard}
                                    key={group.key}
                                >
                                    <SettingsLayout.Block as="li" className={styles.folderHeader}>
                                        <span className={styles.folderIcon}>
                                            <Folder aria-hidden="true" />
                                        </span>
                                        <div className={styles.folderText}>
                                            <Text variant="sm" weight="medium" className={styles.folderName}>
                                                {group.name}
                                            </Text>
                                            {group.path && (
                                                <PathText path={group.path} variant="xs" color="secondary" />
                                            )}
                                        </div>
                                    </SettingsLayout.Block>
                                    {group.configs.map(config => (
                                        <McpProviderConfigRow
                                            key={config.providerId}
                                            config={config}
                                            canOpen={canOpen}
                                            isPending={
                                                openingKey === `${config.providerId}:${config.folderId ?? 'global'}`
                                            }
                                            onOpen={() => void openProviderConfig(config)}
                                            onCopy={() => openEffects.copy(config.path)}
                                        />
                                    ))}
                                </SettingsLayout.Card>
                            ))
                        ) : (
                            <SettingsLayout.Card as="ul" divided>
                                {configGroups[0]!.configs.map(config => (
                                    <McpProviderConfigRow
                                        key={`${config.providerId}:${config.folderId ?? 'global'}`}
                                        config={config}
                                        canOpen={canOpen}
                                        isPending={openingKey === `${config.providerId}:${config.folderId ?? 'global'}`}
                                        onOpen={() => void openProviderConfig(config)}
                                        onCopy={() => openEffects.copy(config.path)}
                                    />
                                ))}
                            </SettingsLayout.Card>
                        )
                    ) : (
                        <SettingsLayout.EmptyCard
                            label={
                                project
                                    ? m.desktop_settings_mcp_provider_project_empty({ name: project.name })
                                    : m.desktop_settings_mcp_provider_empty()
                            }
                        />
                    )}
                </SettingsLayout.Section>
            )}
        </SettingsLayout.Page>
    );
});

function groupProviderConfigs(configs: readonly McpProviderConfig[], project?: Project) {
    const names = project ? folderNames(project.folders) : [];
    const nameById = new Map(project?.folders.map((folder, index) => [folder.id, names[index]]) ?? []);
    const groups: Array<{ key: string; name: string; path?: string; configs: McpProviderConfig[] }> = [];
    const indexByKey = new Map<string, number>();

    for (const config of configs) {
        const key = config.folderId ?? config.folderPath ?? '';
        const existing = indexByKey.get(key);
        if (existing !== undefined) {
            groups[existing]!.configs.push(config);
            continue;
        }
        const label =
            (config.folderId ? nameById.get(config.folderId) : undefined) ??
            config.folderPath?.split(/[\\/]/).filter(Boolean).pop() ??
            'Folder';
        indexByKey.set(key, groups.length);
        groups.push({ key, name: label, path: config.folderPath, configs: [config] });
    }

    return groups;
}

function McpSkeleton() {
    return (
        <div role="status" aria-label={m.desktop_settings_copy_loading_mcp_configuration()}>
            <SettingsLayout.Card divided>
                {[0, 1].map(row => (
                    <SettingsLayout.Block key={row} className={styles.skeletonRow}>
                        <div className={styles.skeletonBody}>
                            <ShimmerBlock className={styles.skeletonTitle} />
                            <ShimmerBlock className={styles.skeletonLine} />
                        </div>
                        <ShimmerBlock className={styles.skeletonSwitch} />
                    </SettingsLayout.Block>
                ))}
            </SettingsLayout.Card>
        </div>
    );
}
