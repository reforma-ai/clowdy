import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { DEFAULT_TASK_REFERENCE_FOLDER_ID } from '@clowdy/protocol';

import { portableGitUrl, resolveBackendFolderId, spaceFolderBindings } from '../backends/spaceSync';
import { openDocument } from '../files/openDocument';
import { openInFiles } from '../files/openInFiles';
import { openEffects } from '../openWith';
import { currentPlace, isPlaceReady } from '../sidePanel/currentPlace';
import { isFolderReference, isUrlReference, linkView, relativeOf } from './taskReferences';

import type { BackendFolder, FolderId, Project, ProjectFolder, TaskId, TaskReference } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { ProjectState, ProjectUi, RootStore } from '../../stores';
import type { Place } from '../sidePanel/currentPlace';

/** What `taskNav` gives: `openTask` takes no options, since `reveal` is its own. */
export interface TaskNav extends Pick<ProjectUi, 'taskId'> {
    openTask: (taskId: TaskId | null) => void;
    /** Opens a document of the project on the Files tab (a path under the docs folder of `folderId`, the main folder's by default). */
    openDoc: (path: string, folderId?: FolderId | null) => void;
    /** Opens a file or folder a task points at in the side panel, or a link in the browser (`openReference`). */
    openReference: (reference: TaskReference) => Promise<boolean>;
    /** Moves the open task to the one under the cursor without a step of its own in the history (`NavHistory.followTask`). */
    followTask: (taskId: TaskId) => void;
}

/** Finds the device's checkout of each shared folder. A binding takes precedence over a Git remote or name match. */
export async function sharedReferenceFoldersOnDevice(
    root: RootStore,
    { backendId, spaceId }: NonNullable<ProjectState['source']>['target'],
    catalog: readonly BackendFolder[],
    project: Project,
    transport: Transport
): Promise<Map<FolderId, ProjectFolder>> {
    const { folders } = project;
    const [bindings, infos] = await Promise.all([
        root.backends
            ? spaceFolderBindings(root.backends, backendId, spaceId, catalog, transport).catch(() => undefined)
            : undefined,
        catalog.some(folder => folder.git) ? transport.getProjectsInfo(project.id).catch(() => undefined) : undefined,
    ]);
    const info = infos?.find(candidate => candidate.projectId === project.id);
    const urls = new Map(info?.folders.map(folder => [folder.folderId, portableGitUrl(folder.remoteUrl)]));
    const linkedPaths = new Map(bindings && [...bindings].map(([path, id]) => [id, path]));
    const resolved = new Map<FolderId, ProjectFolder>();
    for (const folder of folders) {
        const id = resolveBackendFolderId(catalog, folders, folder.id, urls, bindings);
        const linkedPath = id && linkedPaths.get(id);
        if (id && !resolved.has(id) && (!linkedPath || linkedPath === folder.path)) resolved.set(id, folder);
    }
    return resolved;
}

/** Opens an output on its device, in the current worktree when it belongs to that folder. Safe URLs open in the browser. */
export async function openReference(
    root: RootStore,
    project: ProjectState,
    reference: TaskReference,
    target?: { place: Place; transport: Transport }
): Promise<boolean> {
    if (isUrlReference(reference)) {
        const { href } = linkView(reference);

        if (href) openEffects.openUrl(href);
        else toast.error({ message: m.desktop_output_link_unavailable() });

        return href !== undefined;
    }

    const ui = root.projectUi(project.id);
    const binding = target ? undefined : root.activePlaceBinding(ui.projectId);
    const activeProject = binding?.state ?? project;
    const nativeProject = binding?.project ?? project.project;
    const current = target?.place ?? currentPlace({ project: nativeProject, chats: activeProject.chats }, ui);
    const transport = target?.transport ?? binding?.transport ?? root.transportFor({ projectId: nativeProject.id });
    const { folderId } = reference;
    const noun = isFolderReference(reference) ? m.desktop_reference_noun_folder() : m.desktop_reference_noun_file();
    const version = ui.beginSidePanelNavigation();
    const navigationVersion = ui.navigationVersion;
    const isCurrent = () => ui.sidePanelPlaceVersion === version && ui.navigationVersion === navigationVersion;
    const source = project.source;
    const targetFolderId = source && folderId === DEFAULT_TASK_REFERENCE_FOLDER_ID ? current.folder.id : folderId;
    const nativeFolder = nativeProject.folders.find(folder => folder.id === targetFolderId);
    let folder = nativeFolder;
    if (!folder && source && folderId !== DEFAULT_TASK_REFERENCE_FOLDER_ID) {
        if (!source.folders.has(folderId)) await source.ensureFoldersLoaded();
        if (source.folders.has(folderId)) {
            const mapped = await sharedReferenceFoldersOnDevice(
                root,
                source.target,
                source.folderCatalog,
                nativeProject,
                transport
            );
            folder = mapped.get(folderId);
        }
    }

    if (!isCurrent()) return false;

    if (!folder) {
        toast.error({
            message: source?.folders.has(folderId)
                ? m.desktop_space_folders_not_on_device()
                : m.desktop_reference_folder_missing({ noun }),
        });
        return false;
    }

    if (nativeFolder && folder.id !== current.folder.id) {
        toast.error({ message: m.desktop_reference_elsewhere({ noun }) });

        return false;
    }

    const place = folder.id === current.folder.id ? current : { folder };
    // A worktree that is not made yet has nothing to show; one that is made may lack a file the folder's own checkout has.
    if (!isPlaceReady(place)) {
        toast.error({
            get message() {
                return m.desktop_workspace_the_worktree_is_not_made_yet();
            },
        });

        return false;
    }

    const opened = await openInFiles(root, nativeProject.id, place, relativeOf(reference), { isCurrent, transport });

    if (!opened && isCurrent())
        toast.error({
            message: place.workspace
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
