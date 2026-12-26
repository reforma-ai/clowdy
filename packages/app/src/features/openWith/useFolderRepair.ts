import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectState, useRootStore } from '../../stores';
import { nativeFolderDialog } from '../remote/useRemoteMode';
import { locateFolderByDialog, removeFolder } from '../settings/projects/projectActions';
import { spaceClones } from '../spaceFolders/spaceClones';
import { useFolderClone } from '../spaceFolders/useFolderSetupState';

import type { ProjectFolder } from '@clowdy/protocol';

/** What puts right a folder of the project that is gone from the disk: the items `OpenWithMenu` adds under its note. */
export interface FolderRepair {
    /** Clones the repository into the folder's place again; absent when the device knows of none. */
    clone?: () => void;
    /** Asks for the folder's new place, and moves the folder there: its chats stay with it. Absent on a remote environment, where the system's dialog would pick a folder of this computer. */
    locate?: () => void;
    /** Takes the folder out of the project (asking first); absent for the project's only folder. */
    remove?: () => void;
}

/**
 * The repair of a folder that is gone from the disk, or nothing for a folder that is there. Nothing too for the personal space, which makes its folder again at
 * its next start. Only the clone is left where the window cannot ask for a folder (no desktop bridge: tests, the screenshot harness).
 */
export function useFolderRepair(folder: ProjectFolder, missing: boolean): FolderRepair | undefined {
    const root = useRootStore();
    const state = useProjectState();
    const transport = usePlaceTransport();
    const clone = useFolderClone(transport, state.id, folder);
    if (!missing) return undefined;

    const hasDialog = window.desktop?.chooseDirectories !== undefined;
    const canLocate = hasDialog && nativeFolderDialog(transport) !== undefined;
    const canRemove = hasDialog && state.project.folders.length > 1;

    if (!clone && !canLocate && !canRemove) return undefined;

    return {
        clone: clone && (() => void spaceClones.clone(clone)),
        locate: canLocate ? () => void locateFolderByDialog(root, state.project, folder) : undefined,
        remove: canRemove ? () => void removeFolder(root, state.project, folder) : undefined,
    };
}
