import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';

import { isPlaceReady, type Place } from '../sidePanel/currentPlace';
import { terminalsStoreOf } from './useTerminalsStore';

import type { ProjectId } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { RootStore } from '../../stores';

/**
 * Starts a shell of the Terminal tab in a place of the project (a folder's own checkout, or the worktree of a chat), or in a folder below it (`relative`, empty for the place
 * itself), and shows the tab with that shell chosen. Always a new shell: the ones the place has may be busy. Resolves `false`, with a toast that says why and the panel as it
 * was, when no shell could be started (the folder is gone from the disk, the limit of shells is reached, the worktree is not made yet). The tab shows the place the window works
 * in, so a caller offers this only for that place.
 */
export async function openInTerminal(
    root: RootStore,
    projectId: ProjectId,
    place: Place,
    relative: string,
    isCurrent?: () => boolean
): Promise<boolean> {
    const ui = root.projectUi(projectId);
    const version = isCurrent ? undefined : ui.beginSidePanelNavigation();
    const navigation = ui.navigationVersion;
    const current = isCurrent ?? (() => ui.sidePanelPlaceVersion === version && ui.navigationVersion === navigation);
    const store = terminalsStoreOf(root.transportFor({ projectId, workspaceId: place.workspace?.id }));

    if (!isPlaceReady(place)) {
        toast.error({
            get title() {
                return m.desktop_workspace_couldn_t_start_a_terminal();
            },
            get message() {
                return m.desktop_workspace_the_worktree_is_not_made_yet();
            },
        });

        return false;
    }

    // The shells the daemon already runs are read first: a read that comes after the new shell was made would not have it, and forgets what it does not find.
    await store.load(projectId);

    if (!current()) return false;
    const session = await store.start(projectId, place.folder.id, relative || undefined, place.workspace?.id);

    if (!session) {
        toast.error({
            get title() {
                return m.desktop_workspace_couldn_t_start_a_terminal();
            },
            message: store.error || undefined,
        });

        return false;
    }

    if (!current()) return false;
    root.projectUi(projectId).setSidePanelPlace(place);
    root.projectUi(projectId).openSidePanelTab('terminal');

    return true;
}

/**
 * Runs a command an agent wrote in the Terminal tab of the place, and shows the tab with its shell chosen. The shell stays open, and the next command runs in it once it is free
 * (`TerminalsStore.runCommand`). The command still runs when the person has gone elsewhere meanwhile, without the panel following. A toast says so when it could not be run.
 */
export async function runInTerminal(
    root: RootStore,
    projectId: ProjectId,
    place: Place,
    command: string,
    transport: Transport
): Promise<boolean> {
    const ui = root.projectUi(projectId);
    const version = ui.beginSidePanelNavigation();
    const navigation = ui.navigationVersion;
    const store = terminalsStoreOf(transport);
    const ready = isPlaceReady(place);
    const sent =
        ready &&
        (await store.runCommand(projectId, place.folder.id, place.workspace?.id, command, () => {
            if (ui.sidePanelPlaceVersion !== version || ui.navigationVersion !== navigation) return;

            ui.setSidePanelPlace(place, root.daemonIdForTransport(transport));
            ui.openSidePanelTab('terminal');
        }));

    if (!sent) {
        const { error } = store;

        toast.error({
            get title() {
                return m.desktop_workspace_couldn_t_run_the_command();
            },
            get message() {
                return ready ? error || undefined : m.desktop_workspace_the_worktree_is_not_made_yet();
            },
        });
    }

    return sent;
}
