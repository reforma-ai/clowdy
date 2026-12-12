import { Alert, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { ListBoxItem } from '@clowdy/components/List';
import { openConfirmModal, openFormDialog } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { ShimmerBlock } from '@clowdy/components/Shimmer';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { AttentionTriangle, Folder, Globe, Plus } from '@clowdy/icons/14';
import { folderNames } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';

import { PathText } from '../../../shared/PathText';
import { ProjectIcon } from '../../../shared/ProjectIcon';
import { useRootStore } from '../../../stores';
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
    const [selected, setSelected] = useState('global');
    const [openingKey, setOpeningKey] = useState<string>();
    const { scope, pending, reload, upsert, toggle, remove, ensureProviderConfig } = useMcp(root.projects);
    const openApps = useOpenApps();
    const chosen = chosenPrograms(openApps);
    const canOpen = canOpenPaths() && Boolean(chosen.editor ?? chosen.fileManager);

    const project = root.projects.find(item => item.id === selected);
    const selectedId = project?.id ?? '';
    const active = scope(selectedId);

    const countOf = (id: string) => {
        const state = scope(id);
        return state.status === 'ready' ? state.catalog.servers.length : undefined;
    };

    const options = [
        { id: 'global', name: 'Global MCPs', count: countOf(''), project: undefined },
        ...root.projects.map(item => ({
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
            toast.error({ message: error instanceof Error ? error.message : 'Could not open provider config' });
        } finally {
            setOpeningKey(current => (current === key ? undefined : current));
        }
    };

    const openClowdyConfig = async () => {
        const key = 'clowdy:global';
        if (openingKey === key) return;
        setOpeningKey(key);
        try {
            const { path } = await root.transport.createMcpProviderConfig({ providerId: 'clowdy' });
            openPath(path);
        } catch (error) {
            toast.error({ message: error instanceof Error ? error.message : 'Could not open mcp.json' });
        } finally {
            setOpeningKey(current => (current === key ? undefined : current));
        }
    };

    const warnings = active.status === 'ready' ? active.catalog.warnings : [];
    const inheritedCount = active.status === 'ready' ? active.catalog.inheritedCount : 0;
    const configGroups = active.status === 'ready' ? groupProviderConfigs(active.catalog.providerConfigs, project) : [];
    const groupByFolder = Boolean(project && project.folders.length > 1) || configGroups.length > 1;
    const serversDescription = project
        ? inheritedCount > 0
            ? `Available to sessions in ${project.name} alongside ${inheritedCount} global ${inheritedCount === 1 ? 'server' : 'servers'}`
            : `Available to sessions in ${project.name}`
        : 'Available to all agent sessions';

    const confirmRemove = (server: McpServerEntry) => {
        openConfirmModal({
            title: `Remove "${server.name}"?`,
            message: project
                ? `Sessions in ${project.name} will stop receiving this MCP server`
                : 'Agent sessions will stop receiving this MCP server',
            confirmLabel: 'Remove',
            destructive: true,
            initialFocus: 'cancel',
            onConfirm: () => remove(server.id, project?.id),
        });
    };

    const error = (message: string) => (
        <ReadFailed message={`MCP configuration could not be loaded: ${message}`} onRetry={reload} />
    );

    const addServer = (
        <Button color="contrast" size="sm" onPress={() => openServerDialog()}>
            <Plus aria-hidden="true" /> Add MCP server
        </Button>
    );

    return (
        <SettingsLayout.Page description="MCP servers give agents external tools and integrations">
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
                title="Clowdy MCP servers"
                action={
                    <Select
                        aria-label="MCP scope"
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
                        <span className={styles.sectionDescription}>
                            <span>{serversDescription}</span>
                            <ConfigPathLink
                                path={active.catalog.configPath}
                                label={canOpen ? 'Open mcp.json' : 'Copy mcp.json path'}
                                isPending={openingKey === 'clowdy:global'}
                                onPress={() => void openClowdyConfig()}
                            />
                        </span>
                    ) : (
                        serversDescription
                    )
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
                                    canOpen={canOpen}
                                    onToggle={enabled => void toggle(server.id, project?.id, enabled)}
                                    onEdit={() => openServerDialog(server)}
                                    onRemove={() => confirmRemove(server)}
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
                                ? `No MCP servers configured in ${project.name}`
                                : 'No global MCP servers configured'
                        }
                        action={addServer}
                    />
                )}
            </SettingsLayout.Section>

            <SettingsLayout.Section
                title="Provider config files"
                description={
                    project
                        ? `Native provider MCP config files in ${project.name}`
                        : 'Open each provider’s global MCP config file'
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
                                ? `No provider config files available for ${project.name}`
                                : 'No installed providers with known MCP config files'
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
        <div role="status" aria-label="Loading MCP configuration">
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
