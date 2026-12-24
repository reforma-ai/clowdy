import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';

import { openDocument } from '../files/openDocument';
import { openInFiles } from '../files/openInFiles';
import { openEffects } from '../openWith';
import { currentPlace, isPlaceReady } from '../sidePanel/currentPlace';
import { isFolderReference, isUrlReference, linkView, relativeOf } from './taskReferences';

import type { FolderId, TaskId, TaskReference } from '@clowdy/protocol';
import type { ProjectState, ProjectUi, RootStore } from '../../stores';

/** What `taskNav` gives: `openTask` takes no options, since `reveal` is its own. */
export interface TaskNav extends Pick<ProjectUi, 'taskId'> {
    openTask: (taskId: TaskId | null) => void;
    /** Opens a document of the project on the Docs tab (a path under the docs folder of `folderId`, the main folder's by default). */
    openDoc: (path: string, folderId?: FolderId | null) => void;
    /** Opens a file or folder a task points at in the side panel, or a link in the browser (`openReference`). */
    openReference: (reference: TaskReference) => Promise<boolean>;
    /** Moves the open task to the one under the cursor without a step of its own in the history (`NavHistory.followTask`). */
    followTask: (taskId: TaskId) => void;
}

/**
 * Opens a file or folder a task points at in the side panel: a document of the Docs sources on the Docs tab, any other file on the Files tab, a folder in the tree (`openInFiles`
 * says which). The panel shows the place the window works in, which is a folder's own checkout or the worktree of the open chat, so a reference in another folder of the space cannot be
 * shown and a toast says so, as it does for a worktree that is not made yet and a path that is not there. A reference follows its folder, not a worktree: in a chat that works in a worktree
 * the same path is looked for there. A link opens in the browser, unless its address is not safe to open. Resolves whether it opened.
 */
export async function openReference(
    root: RootStore,
    project: ProjectState,
    reference: TaskReference
): Promise<boolean> {
    if (isUrlReference(reference)) {
        const { href } = linkView(reference);

        if (href) openEffects.openUrl(href);
        else toast.error({ message: m.desktop_output_link_unavailable() });

        return href !== undefined;
    }

    const { folderId } = reference;
    const noun = isFolderReference(reference) ? m.desktop_reference_noun_folder() : m.desktop_reference_noun_file();
    const current = currentPlace(project, root.ui.forProject(project.id));

    if (!project.project.folders.some(folder => folder.id === folderId)) {
        toast.error({ message: m.desktop_reference_folder_missing({ noun }) });

        return false;
    }

    if (folderId !== current.folder.id) {
        toast.error({ message: m.desktop_reference_elsewhere({ noun }) });

        return false;
    }

    // A worktree that is not made yet has nothing to show; one that is made may lack a file the folder's own checkout has.
    if (!isPlaceReady(current)) {
        toast.error({
            get message() {
                return m.desktop_workspace_the_worktree_is_not_made_yet();
            },
        });

        return false;
    }

    const opened = await openInFiles(root, project.id, current, relativeOf(reference));

    if (!opened)
        toast.error({
            message: current.workspace
                ? m.desktop_reference_missing_worktree({ noun })
                : m.desktop_reference_missing_disk({ noun }),
        });

    return opened;
}

/**
 * The window state the Tasks screen and its detail panel navigate with (open a task, open a document). `reveal` is whether opening a task also puts the screen where
 * the task shows (`ProjectUi.openTask`): the screen turns it off for the tasks it draws itself, and the panel keeps it for the tasks its links name, which may be anywhere.
 */
export function taskNav(
    root: RootStore,
    project: ProjectState,
    ui: ProjectUi,
    { reveal }: { reveal: boolean }
): TaskNav {
    return {
        get taskId() {
            return ui.taskId;
        },
        openTask: taskId => ui.openTask(taskId, { reveal }),
        openDoc: (path, folderId = null) => void openDocument(root, project, path, folderId),
        openReference: reference => openReference(root, project, reference),
        followTask: taskId => root.history.followTask(taskId),
    };
}
