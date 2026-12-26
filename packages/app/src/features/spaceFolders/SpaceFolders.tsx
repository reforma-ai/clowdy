import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { ListBoxItem } from '@clowdy/components/List';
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

type SetupRoot = Pick<RootStore, 'backends' | 'cloudOnly' | 'transport'>;

export function spaceFolderSetupConnection(root: SetupRoot, space: BackendScope | undefined, account?: string) {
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

/** Why no chat can start in a Space that no reachable device holds: on this computer the user can set it up. */
export function noMachineReason(
    root: Partial<SetupRoot & Pick<RootStore, 'spaceForUiProject'>> | undefined,
    projectId: string
): string {
    const { backends, transport, cloudOnly = false } = root ?? {};
    const space = root?.spaceForUiProject?.(projectId);
    return transport && spaceFolderSetupConnection({ backends, transport, cloudOnly }, space)
        ? m.desktop_space_setup_required()
        : m.desktop_workspace_no_machine_is_available_for_this_space_yet();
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
        window.addEventListener('focus', setup.refresh);
        return () => {
            window.removeEventListener('focus', setup.refresh);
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

/** What stands before the path of a folder that is not connected yet, so a found folder and a place to clone into never look like one in use. */
export function folderPathNote(row: FolderSetupRow, setup: SpaceFolderSetup, device: string): string | undefined {
    if (row.linked || row.job) return undefined;
    // Nobody looked on a computer the account does not have yet, so whether the folder is here is not known.
    if (row.destination || (setup.unpaired && row.target?.path)) return m.desktop_settings_clone_to();
    if (row.path) return m.desktop_space_folders_found_at();
    if (setup.unpaired) return undefined;
    if (!row.searched) return m.desktop_space_folders_searching({ device });
    // The list of the places stands here instead (`FolderCandidates`).
    if (row.candidates.length > 1) return undefined;
    return row.target?.path ? m.desktop_space_folders_clones_to() : m.desktop_space_folders_not_here();
}

/** The path a row of a folder that is not connected yet shows: where it was found, else where a clone would go. */
export function folderSetupPath(row: FolderSetupRow): string {
    if (row.destination) return row.target?.path ?? row.destination;
    if (row.path) return row.path;
    return row.searched && row.candidates.length < 2 ? (row.target?.path ?? '') : '';
}

/** Under the path of a folder: the clone that runs, or what went wrong and the way out of it. */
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
    const clones = !currentPath && !row.linked && !row.path && row.searched && Boolean(row.folder.git);
    const gitMissing = clones && setup.root.githubFor(setup.transport).setup?.git?.installed === false;
    const gitHelp =
        gitMissing ||
        /\b(?:ssh|git authentication|git is not installed|host key|credentials|publickey)\b/i.test(
            row.failure?.message ?? preparationError ?? ''
        );
    const targetProblem = clones ? (row.targetError ?? row.target?.blocked) : undefined;
    const error = row.failure
        ? [row.failure.message, row.failure.hint].filter(Boolean).join('. ')
        : (preparationError ?? targetProblem ?? (gitMissing ? m.desktop_git_not_installed() : undefined));

    return (
        <>
            {row.job && <CloneProgress job={row.job} />}
            {error && (
                <Box gap="xs" align="start">
                    <Text role="alert" variant="sm" color="danger" wrap="anywhere">
                        {error}
                    </Text>
                    {row.failure && <GitHubAccessActions details={row.failure.details} transport={setup.transport} />}
                    {targetProblem && !row.failure && (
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

/**
 * The buttons of one folder. A folder in use only moves (Locate…). One that is not has a way to point at it and one main action: Connect once
 * it is found, Clone once it is known not to be here.
 */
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
    const inUse = Boolean(currentPath || (row.linked && !previousPath));
    const pick = folderPicker(setup, path => {
        if (!setup.isCurrent() || path === currentPath || (row.linked && path === row.path)) return;
        void setup.choosePath(id, path, previousPath, !inUse);
    });

    if (row.job)
        return (
            <Button size="sm" onPress={setup.cancel} isDisabled={setup.attaching}>
                {m.common_cancel()}
            </Button>
        );

    const mayConnect = !row.linked && row.path && !row.destination && (!currentPath || row.path === currentPath);
    const mayClone =
        !inUse && !row.linked && row.folder.git && row.searched && !mayConnect && row.candidates.length < 2;
    const target = row.target;

    return (
        <>
            {pick && (
                <Button
                    size="sm"
                    variant="filling"
                    color="secondary"
                    aria-label={
                        inUse
                            ? m.desktop_settings_project_locate_folder({ name })
                            : m.desktop_space_folders_pick_path({ name })
                    }
                    data-folder-locate={inUse || undefined}
                    onPress={pick}
                    isDisabled={blocked}
                >
                    {inUse ? m.desktop_connections_locate() : m.desktop_settings_copy_choose_folder()}
                </Button>
            )}
            {mayConnect && (
                <Button size="sm" isDisabled={blocked} onPress={() => void setup.connect(id, undefined, previousPath)}>
                    {m.desktop_connections_connect()}
                </Button>
            )}
            {mayClone && (
                <Button
                    size="sm"
                    isDisabled={blocked || !target?.path || Boolean(target.blocked || row.targetError)}
                    disabledReason={blocked ? undefined : (row.targetError ?? target?.blocked)}
                    onPress={() => target?.path && void setup.clone(id, target.path, previousPath)}
                >
                    {m.desktop_settings_clone_submit()}
                </Button>
            )}
        </>
    );
});

/** The copies of one repository the search found: the user says which one the Space works in. */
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
            placeholder={m.desktop_space_folders_several_found()}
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
