import * as m from '@clowdy/i18n/messages';
import { reaction } from 'mobx';
import { useEffect } from 'react';

import { TransportError } from '../../daemon/transport';
import { openBrowseFolderDialog } from '../../shell/BrowseFolderDialog';
import { reasonOf } from '../../shell/cloneJob';
import { isConnected } from '../backends/backendsView';
import { nativeFolderDialog } from '../remote/useRemoteMode';
import { type SpaceFolderSetup, spaceFolderSetupAccount } from './SpaceFolderSetup';

import type { BackendScope } from '@clowdy/protocol';
import type { RootStore } from '../../stores/RootStore';

export interface SpaceFolderSetupScope extends BackendScope {
    account: string;
}

type SetupRoot = Pick<RootStore, 'backends' | 'cloudOnly' | 'transport'>;

/** The account connection of a Space whose folders this computer can hold. */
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

/** The account connection of a Space whose folders can be edited from here: on this computer or another device, and from the web version on the devices of the account. */
export function spaceFolderEditConnection(root: SetupRoot, space: BackendScope | undefined, account?: string) {
    if (!root.cloudOnly) return spaceFolderSetupConnection(root, space, account);
    const connection = space && root.backends?.connectionOfBackend(space.backendId);
    if (
        !connection?.user ||
        (account !== undefined && account !== spaceFolderSetupAccount(connection)) ||
        !isConnected(connection)
    )
        return undefined;
    return connection;
}

export function spaceFolderSetupScope(root: RootStore, projectId: string): SpaceFolderSetupScope | undefined {
    const space = root.spaceForUiProject(projectId);
    const connection = spaceFolderEditConnection(root, space);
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

/** Asks for a folder of the device: the system's dialog on this computer, a list of its folders on another one. */
export function folderPicker(setup: SpaceFolderSetup, picked: (path: string) => void): (() => void) | undefined {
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
