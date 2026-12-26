import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { Input } from '@clowdy/components/Input';
import { GridList, GridListItem, ListBoxItem, RowControls } from '@clowdy/components/List';
import { ProgressBar } from '@clowdy/components/ProgressBar';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { reaction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { type ReactNode, useEffect, useState, useSyncExternalStore } from 'react';

import { useRootStore } from '../../stores';
import { isConnected } from '../backends/backendsView';
import { GitHubAccessActions } from '../changes/GitHubAccessActions';
import { nativeFolderDialog } from '../remote/useRemoteMode';
import { type FolderSetupRow, SpaceFolderSetup, spaceFolderSetupAccount } from './SpaceFolderSetup';
import styles from './SpaceFolders.module.css';

import type { BackendScope } from '@clowdy/protocol';
import type { CloneJob } from '../../shell/cloneJob';
import type { RootStore } from '../../stores/RootStore';

export interface SpaceFolderSetupScope extends BackendScope {
    account: string;
}

export function spaceFolderSetupConnection(root: RootStore, space?: BackendScope, account?: string) {
    const selectedSpace = root.selectedProjectId && root.spaceForUiProject(root.selectedProjectId);
    const connection = space && root.backends?.connectionOfBackend(space.backendId);
    if (
        !window.desktop ||
        root.cloudOnly ||
        root.phase !== 'ready' ||
        !root.transport.isLocal ||
        !selectedSpace ||
        !space ||
        space.backendId !== selectedSpace.backendId ||
        space.spaceId !== selectedSpace.spaceId ||
        !connection?.user ||
        (account !== undefined && account !== spaceFolderSetupAccount(connection)) ||
        !isConnected(connection) ||
        connection.ssh
    )
        return undefined;
    return connection;
}

/** Local setup for the selected Space, alongside its existing folder editor. */
export const SpaceFolders = observer(function SpaceFolders({
    scope,
    projectName,
    isOpen,
    children,
}: {
    scope?: SpaceFolderSetupScope;
    projectName: string;
    isOpen?: () => boolean;
    children?: ReactNode;
}) {
    const root = useRootStore();
    const connection = spaceFolderSetupConnection(root, scope, scope?.account);
    if (!scope || !connection?.user) return children;
    const key = JSON.stringify([scope.account, scope.spaceId, root.daemons.primaryId]);
    return (
        <>
            {!root.backendOnlySelected && children}
            <OpenedSpaceFolders
                key={key}
                initiallyOpen={root.backendOnlySelected}
                create={() =>
                    new SpaceFolderSetup(root, connection, scope.backendId, scope.spaceId, projectName, isOpen)
                }
            />
        </>
    );
});

const OpenedSpaceFolders = observer(function OpenedSpaceFolders({
    initiallyOpen,
    create,
}: {
    initiallyOpen: boolean;
    create: () => SpaceFolderSetup;
}) {
    const root = useRootStore();
    const [setup] = useState(create);
    const [open, setOpen] = useState(initiallyOpen);
    const settingsOpen = root.ui.settingsOpen;
    const localFolders = root.selectedProject?.project.folders ?? [];
    const isResolved =
        setup.status === 'ready' &&
        !setup.busy &&
        !setup.error &&
        setup.rows.length > 0 &&
        setup.rows.every(row => row.linked && localFolders.some(folder => folder.path === row.path));

    useEffect(() => {
        void setup.load();
        const stop = reaction(
            () => setup.isCurrent(),
            current => {
                if (!current) setup.dispose();
            }
        );
        return () => {
            stop();
            setup.dispose();
        };
    }, [setup]);
    useEffect(() => {
        if (!settingsOpen && open) {
            void root.github.refresh();
            void setup.refreshTargets();
        }
    }, [setup, root, open, settingsOpen]);
    useEffect(() => {
        if (!isResolved) return;
        const refresh = () => void setup.find(false);
        window.addEventListener('focus', refresh);
        return () => window.removeEventListener('focus', refresh);
    }, [isResolved, setup]);
    const sourceControl = () => {
        root.ui.setSettingsDaemonId(root.daemons.primaryId);
        root.ui.openSettings('source-control');
    };
    if (isResolved) return null;
    return (
        <section data-testid="space-folder-setup">
            <Button
                size="sm"
                variant="inline"
                aria-expanded={open}
                onPress={() => setOpen(!open)}
                data-testid="space-folder-toggle"
            >
                {m.desktop_space_folders_setup()}
            </Button>
            {open && (
                <div className={styles.body}>
                    <Text variant="sm" color="secondary">
                        {m.desktop_space_folders_description()}
                    </Text>
                    {setup.status === 'loading' && <Text role="status">{m.desktop_space_folders_loading()}</Text>}
                    {setup.error && (
                        <Box gap="sm">
                            <Text role="alert" color="danger">
                                {setup.error}
                            </Text>
                            {setup.status === 'failed' && (
                                <Button size="sm" onPress={() => void setup.load()}>
                                    {m.common_retry()}
                                </Button>
                            )}
                        </Box>
                    )}
                    {setup.status === 'ready' && (
                        <>
                            {setup.rows.length === 0 && (
                                <Text data-testid="space-folders-empty">{m.desktop_space_folders_empty()}</Text>
                            )}
                            <GridList
                                aria-label={m.desktop_settings_copy_folders()}
                                size="lg"
                                keyboardNavigationBehavior="tab"
                                items={setup.rows}
                            >
                                {row => (
                                    <GridListItem id={row.folder.id} textValue={row.folder.name} className={styles.row}>
                                        <FolderRow row={row} setup={setup} />
                                    </GridListItem>
                                )}
                            </GridList>
                            <Box direction="row" gap="sm" wrap>
                                <Button
                                    size="sm"
                                    variant="bordered"
                                    isDisabled={setup.busy || setup.discovering}
                                    onPress={() => void setup.find()}
                                >
                                    {m.desktop_space_folders_find()}
                                </Button>
                                {setup.discovering && (
                                    <Button size="sm" onPress={setup.cancelDiscovery}>
                                        {m.common_cancel()}
                                    </Button>
                                )}
                                <Button
                                    size="sm"
                                    isDisabled={setup.busy || setup.discovering || !setup.connectable.length}
                                    onPress={() => void setup.connect()}
                                    data-testid="space-folders-connect"
                                >
                                    {m.desktop_space_folders_connect()}
                                </Button>
                                <Button
                                    size="sm"
                                    isDisabled={setup.busy || setup.discovering || !setup.clonable.length}
                                    onPress={() => void setup.clone()}
                                    data-testid="space-folders-clone"
                                >
                                    {m.desktop_space_folders_clone()}
                                </Button>
                                {setup.busy && (
                                    <Button
                                        size="sm"
                                        onPress={setup.cancel}
                                        isDisabled={setup.attaching}
                                        data-testid="space-folders-cancel"
                                    >
                                        {m.common_cancel()}
                                    </Button>
                                )}
                            </Box>
                            {setup.discovering && (
                                <ProgressBar aria-label={m.desktop_space_folders_find()} isIndeterminate />
                            )}
                            {(setup.rows.some(row => row.failure || row.targetError) ||
                                root.github.setup?.git.installed === false) && (
                                <Button size="sm" variant="inline" onPress={sourceControl}>
                                    {root.github.setup?.git.installed === false
                                        ? m.desktop_settings_git_install_tool({ name: 'Git' })
                                        : m.desktop_space_folders_source_control()}
                                </Button>
                            )}
                        </>
                    )}
                </div>
            )}
        </section>
    );
});

const FolderRow = observer(function FolderRow({ row, setup }: { row: FolderSetupRow; setup: SpaceFolderSetup }) {
    const choose = nativeFolderDialog(setup.transport);
    const locate = async () => {
        const paths = await choose?.().catch(() => []);
        if (paths?.length === 1) setup.locate(row.folder.id, paths[0]!);
    };
    const destination = async () => {
        const paths = await choose?.().catch(() => []);
        if (paths?.length === 1) await setup.destination(row.folder.id, paths[0]!);
    };
    return (
        <Box gap="xs" fullWidth>
            <Box direction="row" gap="sm" align="center">
                <Checkbox
                    aria-label={row.folder.name}
                    isSelected={row.selected}
                    isDisabled={row.linked}
                    onChange={value => setup.select(row.folder.id, value)}
                />
                <Text weight="medium">{row.folder.name}</Text>
                <RowControls>
                    <Button
                        size="sm"
                        variant="inline"
                        isDisabled={!choose || setup.busy || row.linked}
                        onPress={() => void locate()}
                    >
                        {m.desktop_connections_locate()}
                    </Button>
                </RowControls>
            </Box>
            <Text variant="sm" color="secondary" wrap="anywhere">
                {row.path ?? row.target?.path ?? m.desktop_space_folders_no_path()}
            </Text>
            {row.linked ? (
                <Text variant="sm">{m.desktop_space_folders_connected()}</Text>
            ) : (
                row.path &&
                row.candidates.includes(row.path) && <Text variant="sm">{m.desktop_space_folders_found()}</Text>
            )}
            {!row.linked && row.candidates.length > 1 && (
                <Select
                    aria-label={m.desktop_space_folders_choose_path()}
                    items={row.candidates.map(path => ({ id: path, name: path }))}
                    selectedKey={row.path ?? null}
                    onSelectionChange={(key: unknown) => {
                        if (key) setup.locate(row.folder.id, String(key));
                    }}
                    isDisabled={setup.busy}
                >
                    {item => (
                        <ListBoxItem id={item.id} textValue={item.name}>
                            {item.name}
                        </ListBoxItem>
                    )}
                </Select>
            )}
            {!row.path && row.folder.git && (
                <Box gap="xs">
                    <RowControls>
                        {choose ? (
                            <Button
                                size="sm"
                                variant="inline"
                                isDisabled={setup.busy}
                                onPress={() => void destination()}
                            >
                                {m.desktop_space_folders_change_destination()}
                            </Button>
                        ) : (
                            <Input
                                type="text"
                                aria-label={m.desktop_settings_clone_to()}
                                value={row.destination}
                                onChange={value => void setup.destination(row.folder.id, value)}
                                isDisabled={setup.busy}
                            />
                        )}
                    </RowControls>
                    {(row.target?.blocked || row.targetError) && (
                        <Box gap="xs">
                            <Text role="alert" color="warning" variant="sm">
                                {row.targetError ?? row.target?.blocked}
                            </Text>
                            <Button size="sm" isDisabled={setup.busy} onPress={() => void setup.refreshTargets()}>
                                {m.common_retry()}
                            </Button>
                        </Box>
                    )}
                </Box>
            )}
            {row.job && <CloneProgress job={row.job} />}
            {row.failure && (
                <>
                    <Text role="alert" variant="sm" color="danger">
                        {[row.failure.message, row.failure.hint].filter(Boolean).join(' — ')}
                    </Text>
                    <Text variant="sm">
                        {row.path ? m.desktop_space_folders_connect_retry_hint() : m.desktop_space_folders_retry_hint()}
                    </Text>
                    <GitHubAccessActions details={row.failure.details} transport={setup.transport} />
                </>
            )}
        </Box>
    );
});

function CloneProgress({ job }: { job: CloneJob }) {
    const progress = useSyncExternalStore(job.subscribe, job.getSnapshot);
    return (
        <Box gap="xs">
            <Text variant="sm">{progress.label}</Text>
            <ProgressBar
                aria-label={progress.label}
                value={progress.percent}
                isIndeterminate={progress.percent === undefined}
            />
        </Box>
    );
}
