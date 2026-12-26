import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { ListBoxItem } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { reaction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { useEffect } from 'react';

import { openBrowseFolderDialog } from '../../shell/BrowseFolderDialog';
import { CloneProgress } from '../../shell/CloneProgress';
import { isConnected } from '../backends/backendsView';
import { GitHubAccessActions } from '../changes/GitHubAccessActions';
import { nativeFolderDialog } from '../remote/useRemoteMode';
import { type FolderSetupRow, type SpaceFolderSetup, spaceFolderSetupAccount } from './SpaceFolderSetup';

import type { BackendScope } from '@clowdy/protocol';
import type { RootStore } from '../../stores/RootStore';

export interface SpaceFolderSetupScope extends BackendScope {
    account: string;
}

export function spaceFolderSetupConnection(root: RootStore, space: BackendScope | undefined, account?: string) {
    const connection = space && root.backends?.connectionOfBackend(space.backendId);
    if (
        !window.desktop ||
        root.cloudOnly ||
        !root.transport.isLocal ||
        !connection?.user ||
        (account !== undefined && account !== spaceFolderSetupAccount(connection)) ||
        !isConnected(connection) ||
        connection.ssh
    )
        return undefined;
    return connection;
}

export function spaceFolderSetupScope(root: RootStore, projectId: string): SpaceFolderSetupScope | undefined {
    const space = root.spaceForUiProject(projectId);
    const connection = spaceFolderSetupConnection(root, space);
    return space && connection ? { ...space, account: spaceFolderSetupAccount(connection) } : undefined;
}

export function useFolderSetup(setup: SpaceFolderSetup | undefined): void {
    useEffect(() => {
        if (!setup) return;
        void setup.load();
        const stop = reaction(
            () => setup.isCurrent(),
            current => {
                if (!current) setup.dispose();
            }
        );
        const refresh = () => {
            if (!setup.busy && setup.status === 'ready') void setup.find(false);
        };
        window.addEventListener('focus', refresh);
        return () => {
            window.removeEventListener('focus', refresh);
            stop();
            setup.dispose();
        };
    }, [setup]);

    const settingsOpen = setup?.root.ui.settingsOpen;
    useEffect(() => {
        if (!setup) return;
        void setup.root.githubFor(setup.transport).refresh();
        if (!setup.busy && setup.status === 'ready') void setup.refreshTargets();
    }, [setup, settingsOpen]);
}

function folderPicker(setup: SpaceFolderSetup, picked: (path: string) => void): (() => void) | undefined {
    const { transport } = setup;
    const accept = ([path]: string[]) => {
        if (path) picked(path);
    };
    if (setup.daemonId === setup.root.daemons.primaryId) {
        const choose = nativeFolderDialog(transport);
        return choose && (() => void choose().then(accept, () => undefined));
    }
    if (transport.listDirectories) return () => openBrowseFolderDialog(transport, accept);
    return undefined;
}

export const FolderSetupDetails = observer(function FolderSetupDetails({
    row,
    setup,
    currentPath,
    preparationError,
}: {
    row: FolderSetupRow;
    setup: SpaceFolderSetup;
    currentPath?: string;
    preparationError?: string;
}) {
    const clonePath = !currentPath && !row.linked && (!row.path || row.destination) && row.folder.git;
    const found = !currentPath && row.path && !row.destination && !row.linked && row.candidates.includes(row.path);
    const git = setup.root.githubFor(setup.transport).setup?.git;
    const gitHelp =
        (clonePath && git?.installed === false) ||
        /\b(?:ssh|git authentication|git is not installed|host key|credentials|publickey)\b/i.test(
            row.failure?.message ?? preparationError ?? ''
        );
    const error = row.failure
        ? [row.failure.message, row.failure.hint].filter(Boolean).join(' — ')
        : (preparationError ??
          row.targetError ??
          (row.destination ? undefined : row.target?.blocked) ??
          (clonePath && git?.installed === false ? m.desktop_git_not_installed() : undefined));
    return (
        <>
            {found && (
                <Text variant="sm" color="secondary">
                    {m.desktop_space_folders_found()}
                </Text>
            )}
            {!currentPath && !row.path && !row.target?.path && !row.folder.git && (
                <Text variant="sm" color="secondary">
                    {m.desktop_space_folders_choose_path()}
                </Text>
            )}
            {row.job && <CloneProgress job={row.job} />}
            {error && (
                <Box gap="xs">
                    <Text role="alert" variant="sm" color="danger" wrap="anywhere">
                        {error}
                    </Text>
                    {row.failure && <GitHubAccessActions details={row.failure.details} transport={setup.transport} />}
                    {clonePath && (row.targetError || row.target?.blocked) && (
                        <Button
                            variant="inline"
                            size="sm"
                            isDisabled={setup.busy}
                            onPress={() => void setup.refreshTargets()}
                        >
                            {m.common_retry()}
                        </Button>
                    )}
                    {gitHelp && (
                        <Button
                            variant="inline"
                            size="sm"
                            onPress={() => {
                                setup.root.ui.setSettingsDaemonId(setup.daemonId);
                                setup.root.ui.openSettings('source-control');
                            }}
                        >
                            {m.desktop_conversation_set_up_git()}
                        </Button>
                    )}
                </Box>
            )}
        </>
    );
});

export const FolderSetupActions = observer(function FolderSetupActions({
    row,
    setup,
    previousPath,
    currentPath,
    disabled,
}: {
    row: FolderSetupRow;
    setup: SpaceFolderSetup;
    previousPath?: string;
    currentPath?: string;
    disabled?: boolean;
}) {
    const { id, name } = row.folder;
    const blocked = disabled || setup.busy || !setup.canAttach;
    const choosePath = !currentPath && !row.linked && Boolean(row.folder.git);
    const selectedPath = row.destination || row.path;
    const locate = folderPicker(setup, path => {
        if (!setup.isCurrent()) return;
        if (choosePath) {
            void setup.choosePath(id, path);
        } else if (!row.linked || path !== row.path || (currentPath && currentPath !== path)) {
            void setup.connect(id, path, previousPath);
        }
    });
    const clone = () => {
        const path = row.target?.path;
        if (!path) return;
        const start = () => void setup.clone(id, path, previousPath);
        if (row.destination && row.destination !== path) {
            openConfirmModal({
                title: m.desktop_settings_copy_clone_repository(),
                message: <Text wrap="anywhere">{m.desktop_space_folders_clone_into({ path })}</Text>,
                confirmLabel: m.desktop_settings_clone_submit(),
                onConfirm: start,
            });
        } else {
            start();
        }
    };
    if (row.job)
        return (
            <Button size="sm" onPress={setup.cancel} isDisabled={setup.attaching}>
                {m.common_cancel()}
            </Button>
        );
    return (
        <>
            {locate && (
                <Button
                    size="sm"
                    variant="filling"
                    color="secondary"
                    aria-label={
                        choosePath
                            ? m.desktop_space_folders_pick_path({ name })
                            : m.desktop_settings_project_locate_folder({ name })
                    }
                    data-folder-locate={Boolean(currentPath || (row.linked && !previousPath)) || undefined}
                    onPress={locate}
                    isDisabled={blocked}
                >
                    {choosePath ? m.desktop_settings_copy_choose_folder() : m.desktop_connections_locate()}
                </Button>
            )}
            {!row.linked && selectedPath && (!currentPath || selectedPath === currentPath) && (
                <Button
                    size="sm"
                    isDisabled={blocked}
                    onPress={() => void setup.connect(id, selectedPath, previousPath)}
                >
                    {m.desktop_connections_connect()}
                </Button>
            )}
            {choosePath && (!row.path || row.destination) && (
                <Button
                    size="sm"
                    isDisabled={blocked || !row.target?.path || Boolean(row.target?.blocked || row.targetError)}
                    disabledReason={blocked ? undefined : (row.targetError ?? row.target?.blocked)}
                    onPress={clone}
                >
                    {m.desktop_settings_clone_submit()}
                </Button>
            )}
        </>
    );
});

export const FolderCandidates = observer(function FolderCandidates({
    row,
    setup,
}: {
    row: FolderSetupRow;
    setup: SpaceFolderSetup;
}) {
    if (row.linked || row.candidates.length < 2) return null;
    return (
        <Select
            aria-label={m.desktop_space_folders_choose_path()}
            size="sm"
            items={row.candidates.map(path => ({ id: path, name: path }))}
            selectedKey={row.destination ? null : (row.path ?? null)}
            onSelectionChange={(key: unknown) => {
                if (key) setup.chooseCandidate(row.folder.id, String(key));
            }}
            isDisabled={setup.busy || !setup.canAttach}
        >
            {item => (
                <ListBoxItem id={item.id} textValue={item.name}>
                    {item.name}
                </ListBoxItem>
            )}
        </Select>
    );
});
