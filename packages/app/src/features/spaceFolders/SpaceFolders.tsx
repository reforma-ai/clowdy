import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { reaction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { useEffect } from 'react';

import { TransportError } from '../../daemon/transport';
import { openBrowseFolderDialog } from '../../shell/BrowseFolderDialog';
import { CloneProgress } from '../../shell/CloneProgress';
import { reasonOf } from '../../shell/cloneJob';
import { isConnected } from '../backends/backendsView';
import { GitHubAccessActions } from '../changes/GitHubAccessActions';
import { nativeFolderDialog } from '../remote/useRemoteMode';
import { type FolderSetupRow, type SpaceFolderSetup, spaceFolderSetupAccount } from './SpaceFolderSetup';
import { type FolderClone, spaceClones } from './spaceClones';

import type { BackendScope } from '@clowdy/protocol';
import type { RootStore } from '../../stores/RootStore';
import type { FolderView } from '../settings/projects/projectView';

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

/** What the relay, and a machine behind it, answer to a request they are too old to know. It is an ordinary refusal, told apart by its words alone. */
const UNKNOWN_REQUEST = /^This (?:daemon request is not supported|machine does not support this daemon request)$/;

/** Why the folders of a Space could not get their places on a device. */
export function placementFailure(root: RootStore, error: unknown, daemonId = root.daemons.primaryId): string {
    if (daemonId !== root.daemons.primaryId && error instanceof TransportError) {
        const device = root.daemonLabel(daemonId);
        if (UNKNOWN_REQUEST.test(error.message)) return m.desktop_space_folders_update_device({ device });
        switch (error.status) {
            case 501:
                return m.desktop_space_folders_update_device({ device });
            case 502:
            case 503:
            case 504:
                return m.desktop_space_folders_relay_unavailable({ device });
            case 401:
            case 403:
                return m.desktop_space_folders_device_access({ device });
        }
    }
    const { message, hint } = reasonOf(error, m.desktop_space_folders_place_failed());
    return [message, hint].filter(Boolean).join('. ');
}

/** Under the path of a folder: the clone that runs, else what the folder still needs, or what went wrong and the way out of it. */
export const FolderSetupDetails = observer(function FolderSetupDetails({
    row,
    setup,
    view,
    clone,
    preparationError,
}: {
    row: FolderSetupRow;
    setup: SpaceFolderSetup;
    /** The folder in the Space's project on the device; absent for one that has no place there. */
    view?: FolderView;
    clone?: FolderClone;
    preparationError?: string;
}) {
    const job = clone && spaceClones.jobOf(clone.projectId, clone.folderId);
    if (job) return <CloneProgress job={job} />;

    const state = view?.setup;
    const failure = row.failure ?? (clone && spaceClones.failureOf(clone));
    const gitMissing =
        Boolean(state?.cloneUrl) && setup.root.githubFor(setup.transport).setup?.git?.installed === false;
    const error = failure
        ? [failure.message, failure.hint].filter(Boolean).join('. ')
        : (preparationError ?? (gitMissing ? m.desktop_git_not_installed() : undefined));
    const needsGitHelp =
        gitMissing ||
        /\b(?:ssh|git authentication|git is not installed|host key|credentials|publickey)\b/i.test(error ?? '');
    const note = !view
        ? setup.unpaired
            ? undefined
            : m.desktop_space_folders_not_on_device()
        : !state
          ? undefined
          : state.cloning
            ? m.desktop_settings_clone_pending()
            : row.candidates.length > 0
              ? row.candidates.length > 1
                  ? m.desktop_space_folders_several_found()
                  : m.desktop_space_folders_used_elsewhere()
              : state.hasFiles
                ? m.desktop_space_folders_has_files()
                : state.cloneUrl
                  ? m.desktop_space_folders_not_cloned()
                  : m.desktop_space_folders_needs_files();

    return (
        <>
            {note && (
                <Text variant="sm" color="warning">
                    {note}
                </Text>
            )}
            {error && (
                <Box gap="xs" align="start">
                    <Text role="alert" variant="sm" color="danger" wrap="anywhere">
                        {error}
                    </Text>
                    {failure && <GitHubAccessActions details={failure.details} transport={setup.transport} />}
                    {needsGitHelp && (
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
            {clone && state?.hasFiles && (
                <Box align="start">
                    <Button
                        size="sm"
                        variant="bordered"
                        isDisabled={setup.busy || gitMissing}
                        onPress={() => {
                            setup.forgetFailures();
                            void spaceClones.clone({ ...clone, moveAside: true });
                        }}
                    >
                        {m.desktop_space_folders_move_aside()}
                    </Button>
                </Box>
            )}
        </>
    );
});

/** The buttons of one folder: Locate… says where it is instead, and Clone gets the repository of one that has none here yet. */
export const FolderSetupActions = observer(function FolderSetupActions({
    row,
    setup,
    view,
    clone,
    isDisabled,
}: {
    row: FolderSetupRow;
    setup: SpaceFolderSetup;
    view?: FolderView;
    clone?: FolderClone;
    isDisabled?: boolean;
}) {
    if (clone && spaceClones.isRunning(clone.projectId, clone.folderId))
        return (
            <Button size="sm" data-folder-setup onPress={() => spaceClones.cancel(clone.projectId, clone.folderId)}>
                {m.common_cancel()}
            </Button>
        );

    const isReady = Boolean(view && !view.setup && !view.missing);
    const blocked = isDisabled || setup.busy || setup.unpaired || Boolean(view?.setup?.cloning);
    const previousPath = view?.folder.path;
    const pick = folderPicker(setup, path => {
        if (setup.isCurrent() && path !== previousPath)
            void setup.choosePath(row.folder.id, path, { previousPath, create: !isReady });
    });

    return (
        <>
            {pick && (
                <Button
                    size="sm"
                    variant="filling"
                    color="secondary"
                    aria-label={m.desktop_settings_project_locate_folder({ name: row.folder.name })}
                    data-folder-locate={isReady || undefined}
                    data-folder-setup={!isReady || undefined}
                    onPress={pick}
                    isDisabled={blocked}
                >
                    {m.desktop_connections_locate()}
                </Button>
            )}
            {clone && !view?.setup?.hasFiles && (
                <Button
                    size="sm"
                    data-folder-setup
                    isDisabled={blocked}
                    onPress={() => {
                        setup.forgetFailures();
                        void spaceClones.clone(clone);
                    }}
                >
                    {m.desktop_settings_clone_submit()}
                </Button>
            )}
        </>
    );
});

/** The copies of one repository on the device: the user says which one the Space works in. */
export const FolderCandidates = observer(function FolderCandidates({
    row,
    setup,
    view,
}: {
    row: FolderSetupRow;
    setup: SpaceFolderSetup;
    view?: FolderView;
}) {
    if ((view && !view.setup) || view?.setup?.cloning || !row.candidates.length) return null;
    return (
        <Select
            aria-label={m.desktop_space_folders_choose_path()}
            placeholder={m.desktop_space_folders_choose_path()}
            size="sm"
            items={row.candidates.map(path => ({ id: path, name: path }))}
            selectedKey={null}
            onSelectionChange={(key: unknown) => {
                if (key)
                    void setup.choosePath(row.folder.id, String(key), {
                        previousPath: view?.folder.path,
                        create: false,
                    });
            }}
            isDisabled={setup.busy}
        >
            {item => (
                <ListBoxItem id={item.id} textValue={item.name}>
                    {item.name}
                </ListBoxItem>
            )}
        </Select>
    );
});
