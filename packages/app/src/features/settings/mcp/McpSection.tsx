import { Alert, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { ListBoxItem } from '@clowdy/components/List';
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

import { PathText } from '../../../shared/PathText';
import { ProjectIcon } from '../../../shared/ProjectIcon';
import { useRootStore } from '../../../stores';
import { daemonProjects, useTargetTransport } from '../../../stores/daemonScope';
import { canOpenPaths, chosenPrograms, openEffects, useOpenApps } from '../../openWith/openApps';
import { ReadFailed } from '../ReadFailed';
import { ConfigPathLink } from './ConfigPathLink';
import { McpProviderConfigRow } from './McpProviderConfigRow';
import styles from './McpSection.module.css';
import { McpServerForm } from './McpServerDialog';
import { McpServerRow } from './McpServerRow';
import { useMcp } from './useMcp';

import type { McpProviderConfig, McpServerEntry, Project } from '@clowdy/protocol';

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

    const countOf = (id: string) => {
        const state = scope(id);
        return state.status === 'ready' ? state.catalog.servers.length : undefined;
    };

    const options = [
        { id: 'global', name: m.desktop_settings_mcp_global(), count: countOf(''), project: undefined },
        ...projects.map(item => ({
            id: item.id,
            name: item.name,
            count: countOf(item.id),
            project: item,
        })),
    ];

    const openServerDialog = (server?: McpServerEntry) => {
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

    const addServer = (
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
                        icon={project ? <ProjectIcon project={project} /> : <Globe />}
                        items={options}
                        selectedKey={selectedId || 'global'}
                        onSelectionChange={(key: unknown) => typeof key === 'string' && setSelected(key)}
                    >
                        {item => (
                            <ListBoxItem
                                id={item.id}
                                text={`${item.name}${item.count === undefined ? '' : ` (${item.count})`}`}
                                icon={item.project ? <ProjectIcon project={item.project} /> : <Globe />}
                            />
                        )}
                    </Select>
                }
                description={
                    active.status === 'ready' && active.catalog.configPath ? (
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
                {active.status === 'loading' ? (
                    <McpSkeleton />
                ) : active.status === 'failed' ? (
                    error(active.message)
                ) : active.catalog.servers.length > 0 ? (
                    <>
                        <SettingsLayout.Card as="ul" divided>
                            {active.catalog.servers.map(server => (
                                <McpServerRow
                                    key={server.id}
                                    server={server}
                                    isPending={pending.has(server.id)}
                                    isAuthPending={authPending.has(server.id)}
                                    canOpen={canOpen}
                                    onToggle={enabled => void toggle(server.id, project?.id, enabled)}
                                    onEdit={() => openServerDialog(server)}
                                    onRemove={() => confirmRemove(server)}
                                    onSignIn={() => void signIn(server, project?.id)}
                                    onSignOut={() => void signOut(server, project?.id)}
                                    onProbe={() => void probe(server, project?.id)}
                                    onOpenSource={server.sourceFile ? () => openPath(server.sourceFile!) : undefined}
                                />
                            ))}
                        </SettingsLayout.Card>
                        <SettingsLayout.ListActions>{addServer}</SettingsLayout.ListActions>
                    </>
                ) : (
                    <SettingsLayout.EmptyCard
                        label={
                            project
                                ? m.desktop_settings_mcp_project_empty({ name: project.name })
                                : m.desktop_settings_mcp_global_empty()
                        }
                        action={addServer}
                    />
                )}
            </SettingsLayout.Section>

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
                                        {group.path && <PathText path={group.path} variant="xs" color="secondary" />}
                                    </div>
                                </SettingsLayout.Block>
                                {group.configs.map(config => (
                                    <McpProviderConfigRow
                                        key={config.providerId}
                                        config={config}
                                        canOpen={canOpen}
                                        isPending={openingKey === `${config.providerId}:${config.folderId ?? 'global'}`}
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
