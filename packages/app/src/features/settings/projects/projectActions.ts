import { openConfirmModal } from '@clowdy/components/modals';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { folderNames, mainFolder, NO_PROJECT_ICON } from '@clowdy/protocol';
import { runInAction } from 'mobx';
import { createElement } from 'react';

import { folderRemovalMessage } from '../../../bridge/folderRemovalMessage';
import { PlaceTransportProvider } from '../../../daemon/usePlaceTransport';
import { displayError } from '../../../shared/i18nDaemon';
import { PathText } from '../../../shared/PathText';
import { isConnected } from '../../backends/backendsView';
import { spaceSyncStatus } from '../../backends/SpaceBackendSection';
import { perform } from '../../chats/commands';
import { nativeFolderDialog } from '../../remote/useRemoteMode';
import { newMainMessage, removalMessage } from './projectView';
import { blobToBinary, dataUrlToBinary } from './spaceIconCodec';
import { MAX_ICON_SOURCE_BYTES, squareIcon } from './squareIcon';

import type { OpenConfirmModalOptions } from '@clowdy/components/modals';
import type { Project, ProjectFolder, ProjectInfo, ProjectSettings } from '@clowdy/protocol';
import type { AppliedSpaceFolderEdit, SpaceFolderEdit } from '../../../bridge/spaceFolders';
import type { CommandInput } from '../../../daemon/transport';
import type { RootStore } from '../../../stores';

/** What `project.updateFolder` changes: a field left out stays, `null` clears it. */
export type FolderSettingsPatch = Extract<CommandInput, { type: 'project.updateFolder' }>['settings'];

/** Shows the project in the window, with Settings closed: one step for back and forward, not two. */
export function openProject(root: Pick<RootStore, 'selectProject' | 'ui'>, project: Project): void {
    runInAction(() => {
        root.selectProject(project.id);
        root.ui.closeSettings();
    });
}

/** Whether the Space is in no account: it was never connected, or it was deleted there. Only such a Space is removed from this device. */
export function isOnlyHere(root: Pick<RootStore, 'backends'>, project: Pick<Project, 'id'>): boolean {
    const { backends } = root;
    return !backends?.available || (backends.workerStatus === 'ready' && !spaceSyncStatus(backends, project.id).link);
}

/** Hides the Space on this device, and says where it is shown again. */
export function hideSpace(root: Pick<RootStore, 'setSpaceHidden'>, project: Project): void {
    root.setSpaceHidden(project, true);
    toast.info({
        message: m.desktop_space_hidden_notice({ name: project.name }),
        action: { label: m.desktop_conversation_undo(), onPress: () => root.setSpaceHidden(project, false) },
    });
}

export async function renameProject(root: RootStore, project: Project, name: string): Promise<boolean> {
    return (await perform(root, { type: 'project.update', projectId: project.id, name })).ok;
}

/** `null` in a field clears it, so the project follows the daemon's own choice again. */
export async function setProjectDefaults(
    root: RootStore,
    project: Project,
    settings: { [K in keyof ProjectSettings]?: ProjectSettings[K] | null }
): Promise<boolean> {
    const ok = (await perform(root, { type: 'project.update', projectId: project.id, settings })).ok;
    if (ok && 'icon' in settings && !project.personal) {
        const link = root.backends?.linkOf(project.id);
        const conn = link ? root.backends?.connectionOfBackend(link.backendId) : undefined;
        if (link && conn && isConnected(conn)) {
            const path = `/v1/spaces/${encodeURIComponent(link.spaceId)}/icon`;
            if (settings.icon === NO_PROJECT_ICON) {
                void root.backends!.request(conn.id, 'DELETE', path).catch(() => undefined);
            } else if (typeof settings.icon === 'string') {
                const binary = dataUrlToBinary(settings.icon);
                if (binary) void root.backends!.uploadBinary(conn.id, 'PUT', path, binary).catch(() => undefined);
            } else if (settings.icon === null) {
                void root
                    .workspaceBindingFor(project.id)
                    .transport.getProjectIcon(project.id)
                    .then(async blob => {
                        if (blob) {
                            await root.backends!.uploadBinary(conn.id, 'PUT', path, await blobToBinary(blob));
                        } else {
                            await root.backends!.request(conn.id, 'DELETE', path);
                        }
                    })
                    .catch(() => undefined);
            }
        }
    }
    return ok;
}

/**
 * Makes the picture the project's icon, drawn small first (`squareIcon`) so the project carries it in its settings. A file over
 * `MAX_ICON_SOURCE_BYTES`, one that is not a picture, and the daemon's refusal are toasts. Resolves to whether the icon was saved.
 */
export async function uploadProjectIcon(root: RootStore, project: Project, file: File): Promise<boolean> {
    if (file.size > MAX_ICON_SOURCE_BYTES) {
        toast.error({
            message: m.desktop_project_icon_too_large({ file: file.name, size: MAX_ICON_SOURCE_BYTES / 1024 / 1024 }),
        });

        return false;
    }

    let icon: string;

    try {
        icon = await squareIcon(file);
    } catch {
        toast.error({ message: m.desktop_couldn_t_read_name_as_a_picture({ name: file.name }) });

        return false;
    }

    return setProjectDefaults(root, project, { icon });
}

/** Clears an uploaded picture, so the main folder's favicon shows again, or the folder icon when it has none. */
export async function restoreFolderIcon(root: RootStore, project: Project): Promise<boolean> {
    return setProjectDefaults(root, project, { icon: null });
}

/** Hides the main folder's favicon, so the project shows the folder icon. */
export async function removeProjectIcon(root: RootStore, project: Project): Promise<boolean> {
    return setProjectDefaults(root, project, { icon: NO_PROJECT_ICON });
}

/** Saves the order the person dragged the projects to; the list goes back to the daemon's order when it refuses. */
export async function reorderProjects(root: RootStore, projects: readonly Project[]): Promise<void> {
    const result = await root.reorderProjects(projects.map(project => project.id));

    if (!result.ok) toast.error({ message: displayError(result.error) });
}

const expectedFoldersOf = (project: Project) => project.folders.map(({ id, path }) => ({ id, path }));

/** Rebase an append-only edit once if another editor added a folder before the command arrived. */
export async function addFolders(root: RootStore, project: Project, picked: readonly string[]): Promise<void> {
    try {
        const transport = root.workspaceBindingFor(project.id).transport;
        for (let attempt = 0; attempt < 2; attempt++) {
            const { projects } = await transport.getRootSnapshot();
            const current = projects.find(candidate => candidate.id === project.id) ?? root.projectById(project.id);
            if (!current) return;

            const known = new Set(current.folders.map(folder => folder.path));
            const added = [...new Set(picked)].filter(path => !known.has(path));
            if (!added.length) return;

            const result = await root.command({
                type: 'project.update',
                projectId: current.id,
                expectedFolders: expectedFoldersOf(current),
                folders: [...current.folders.map(({ id }) => ({ id })), ...added.map(path => ({ path }))],
            });
            if (result.ok) {
                void root.syncProjectFolders((result.data as { project: Project }).project);
                return;
            }
            if (result.error.code !== 'conflict' || attempt === 1) throw new Error(displayError(result.error));
        }
    } catch (error) {
        toast.error({ message: displayError(error) });
    }
}

function confirmFolderChange(
    dialog: Pick<OpenConfirmModalOptions, 'title' | 'description' | 'message' | 'confirmLabel'>,
    apply: () => Promise<Project | false>
): Promise<boolean> {
    return new Promise(resolve => {
        let saved = false;
        openConfirmModal(
            {
                ...dialog,
                confirmColor: 'contrast',
                initialFocus: 'cancel',
                errorIn: 'dialog',
                onConfirm: async () => {
                    saved = Boolean(await apply());
                },
            },
            { onClose: () => resolve(saved) }
        );
    });
}

function spaceFolderEdit(project: Project, paths: readonly string[]): SpaceFolderEdit {
    return {
        projectId: project.id,
        expectedFolders: expectedFoldersOf(project),
        folders: paths.map(path => {
            const existing = project.folders.find(folder => folder.path === path);
            return existing ? { id: existing.id } : { path };
        }),
    };
}

/** Replaces the folder list as one edit, keeping the identity and settings of folders already in the space. */
async function saveSpaceFolders(
    root: RootStore,
    project: Project,
    paths: readonly string[],
    trashed?: AppliedSpaceFolderEdit,
    folderArchiveToken?: string
): Promise<Project> {
    const initial = project.folders;
    const matches = (candidate: Project | undefined) =>
        candidate?.folders.length === initial.length &&
        initial.every((folder, index) => {
            const latest = candidate.folders[index];
            return folder.id === latest?.id && folder.path === latest.path;
        });
    const observed = root.projectById?.(project.id) ?? root.projects.find(candidate => candidate.id === project.id);
    if (!trashed && !matches(observed)) {
        const { projects } = await root.workspaceBindingFor(project.id).transport.getRootSnapshot();
        if (!matches(projects.find(candidate => candidate.id === project.id))) {
            throw new Error(m.desktop_settings_space_folders_reopen());
        }
    }

    const { result, notTrashed } = trashed ?? {
        result: await root.command({
            type: 'project.update',
            ...spaceFolderEdit(project, paths),
            folderArchiveToken,
        }),
        notTrashed: [],
    };
    if (!result.ok) throw new Error(displayError(result.error));

    if (notTrashed.length) {
        toast.error({ message: m.desktop_settings_trash_failed({ paths: notTrashed.join(', ') }) });
    }
    const names = folderNames(initial);
    const removedNames = names.filter((_, index) => !paths.includes(initial[index]!.path));
    const updated = (result.data as { project: Project }).project;
    void root.syncProjectFolders?.(updated, { removedFolderNames: removedNames });
    return updated;
}

/** Confirms the removal before changing the space or moving the folder to Trash. */
export async function removeFolder(
    root: RootStore,
    project: Project,
    folder: ProjectFolder,
    offerTrash = false
): Promise<boolean> {
    const remaining = project.folders.filter(other => other.id !== folder.id);
    if (!remaining.length || remaining.length === project.folders.length) return false;

    const paths = remaining.map(other => other.path);
    const confirmLocal = window.desktop?.confirmSpaceFolderRemoval;
    const binding = root.workspaceBindingFor(project.id);
    const transport = binding.transport;
    if (offerTrash && confirmLocal && (binding.capabilities?.localFilesystem ?? binding.isLocal)) {
        const response = await confirmLocal({ type: 'edit', ...spaceFolderEdit(project, paths) });
        if ('canceled' in response) return false;
        await saveSpaceFolders(root, project, paths, response);
        return true;
    }
    const names = folderNames(project.folders);
    const name = names[project.folders.findIndex(other => other.id === folder.id)] ?? folder.path;
    const nextMain = folder.id === mainFolder(project).id ? mainFolder({ folders: remaining }).path : undefined;
    try {
        const preview = await transport.getFolderRemovalPreview(project.id, folder.id);
        return confirmFolderChange(
            {
                title: m.desktop_remove_name({ name }),
                description: createElement(
                    PlaceTransportProvider,
                    { value: transport },
                    createElement(PathText, { path: folder.path, variant: 'md', color: 'secondary' })
                ),
                message: folderRemovalMessage(preview, nextMain),
                confirmLabel: m.desktop_remove_folder(),
            },
            () => saveSpaceFolders(root, project, paths, undefined, preview.archiveToken)
        );
    } catch (error) {
        toast.error({ message: displayError(error) });
        return false;
    }
}

/** An ordinary reorder applies immediately. Changing the main folder asks first. */
export async function reorderSpaceFolders(
    root: RootStore,
    project: Project,
    folders: readonly ProjectFolder[]
): Promise<boolean> {
    const [first] = folders;
    if (!first || folders.every((folder, index) => folder.id === project.folders[index]?.id)) return false;
    const paths = folders.map(folder => folder.path);
    const apply = () => saveSpaceFolders(root, project, paths);
    if (first.id === mainFolder(project).id) return Boolean(await apply());
    return confirmFolderChange(
        {
            title: m.desktop_make_name_the_main_folder({ name: folderNames(folders)[0] ?? first.path }),
            message: newMainMessage(project.name, first.path),
            confirmLabel: m.common_confirm(),
        },
        apply
    );
}

/**
 * Saves what the worktrees made from one folder of the project start from and need (the Workspace dialog); `null` in a field clears it. The daemon's refusal is a toast.
 * Resolves to whether it was saved.
 */
export async function setFolderSettings(
    root: RootStore,
    project: Pick<Project, 'id'>,
    folder: Pick<ProjectFolder, 'id'>,
    settings: FolderSettingsPatch
): Promise<boolean> {
    return (await perform(root, { type: 'project.updateFolder', projectId: project.id, folderId: folder.id, settings }))
        .ok;
}

/**
 * Puts a folder of the project at another place on the disk, for a folder that was moved or renamed outside Clowdy: the folder stays the same folder of the project, in
 * the same order, so the chats that work in it stay with it (an agent that worked there starts over from the record on its next turn). The daemon checks the path as
 * it does a new folder's, and the main folder waits for the agents; a refusal is a toast. Resolves to whether it was saved.
 */
export async function locateFolder(
    root: RootStore,
    project: Project,
    folder: ProjectFolder,
    path: string
): Promise<boolean> {
    try {
        const { projects } = await root.workspaceBindingFor(project.id).transport.getRootSnapshot();
        const current = projects.find(candidate => candidate.id === project.id);
        if (!current?.folders.some(other => other.id === folder.id && other.path === folder.path)) {
            throw new Error(m.desktop_settings_space_folders_reopen());
        }
        const folders = current.folders.map(other =>
            other.id === folder.id ? { id: other.id, path } : { id: other.id }
        );
        const result = await perform(root, {
            type: 'project.update',
            projectId: project.id,
            folders,
            expectedFolders: expectedFoldersOf(current),
        });
        return result.ok;
    } catch (error) {
        toast.error({ message: displayError(error) });
        return false;
    }
}

/**
 * Asks where the folder is now, with the desktop's folder dialog (it takes several; the first is the new place), and moves the folder there (`locateFolder`). Resolves
 * to whether it was moved: false when the person closed the dialog, the window has none (a page outside the desktop app), or the daemon refused.
 */
export async function locateFolderByDialog(root: RootStore, project: Project, folder: ProjectFolder): Promise<boolean> {
    const choose = nativeFolderDialog(root.workspaceBindingFor(project.id).transport);

    if (!choose) return false;

    const [path] = await choose();

    return path ? locateFolder(root, project, folder, path) : false;
}

/** Asks before removing the space. The local desktop can offer to move safe folders to Trash. */
export async function removeProject(root: RootStore, project: Project, info: ProjectInfo | undefined): Promise<void> {
    const confirmLocal = window.desktop?.confirmSpaceFolderRemoval;
    const expectedFolders = expectedFoldersOf(project);
    const binding = root.workspaceBindingFor(project.id);
    if (confirmLocal && (binding.capabilities?.localFilesystem ?? binding.isLocal)) {
        try {
            const response = await confirmLocal({ type: 'delete', projectId: project.id, expectedFolders });
            if ('canceled' in response) return;
            if (!response.result.ok) throw new Error(displayError(response.result.error));
            if (response.notTrashed.length) {
                toast.error({
                    message: m.desktop_settings_trash_deleted_space_failed({ paths: response.notTrashed.join(', ') }),
                });
            }
        } catch (error) {
            toast.error({ message: displayError(error) });
        }
        return;
    }

    openConfirmModal({
        title: m.desktop_remove_name({ name: project.name }),
        message: removalMessage(
            project.name,
            project.folders.map(folder => folder.path),
            info
        ),
        confirmLabel: m.desktop_settings_copy_remove_space(),
        initialFocus: 'cancel',
        errorIn: 'dialog',
        destructive: true,
        onConfirm: async () => {
            const result = await root.command({ type: 'project.delete', projectId: project.id, expectedFolders });
            if (!result.ok) throw new Error(displayError(result.error));
        },
    });
}
