import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { folderChooser } from '../../shell/folderChooser';
import { useProjectState, useRootStore } from '../../stores';
import { locateFolderByDialog, removeFolder } from '../settings/projects/projectActions';
import { spaceClones } from '../spaceFolders/spaceClones';
import { useFolderClone } from '../spaceFolders/useFolderSetupState';

import type { ProjectFolder } from '@clowdy/protocol';

/** What puts right a folder of the project that is gone from the disk: the items `OpenWithMenu` adds under its note. */
export interface FolderRepair {
    /** Clones the repository into the folder's place again; absent when the device knows of none. */
    clone?: () => void;
    /** Asks for the folder's new place on its device, and moves the folder there: its chats stay with it. */
    locate?: () => void;
    /** Takes the folder out of the project on this device (asking first); absent for the project's only folder. */
    remove?: () => void;
}

/**
 * The repair of a folder that is gone from the disk, or nothing for a folder that is there. Nothing too for the personal space, which makes its folder again at
 * its next start.
 */
export function useFolderRepair(folder: ProjectFolder, missing: boolean): FolderRepair | undefined {
    const root = useRootStore();
    const state = useProjectState();
    const transport = usePlaceTransport();
    const clone = useFolderClone(transport, state.id, folder);
    if (!missing) return undefined;

    const canLocate = folderChooser(transport) !== undefined;
    const canRemove = state.project.folders.length > 1;

    if (!clone && !canLocate && !canRemove) return undefined;

    return {
        clone: clone && (() => void spaceClones.clone(clone)),
        locate: canLocate ? () => void locateFolderByDialog(root, transport, state.project, folder) : undefined,
        remove: canRemove ? () => void removeFolder(root, transport, state.project, folder) : undefined,
    };
}
