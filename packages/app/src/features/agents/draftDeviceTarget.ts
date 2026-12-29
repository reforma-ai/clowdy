import * as m from '@clowdy/i18n/messages';
import { folderNames } from '@clowdy/protocol';

import { portableGitUrl, resolveBackendFolderId, spaceFolderBindings } from '../backends/spaceSync';

import type { BackendFolder, ProjectFolder, ProjectInfo } from '@clowdy/protocol';
import type { ProjectState, RootStore } from '../../stores';
import type { DaemonMachineChoice } from '../../stores/RootStore';

/** What `WorkspaceProvisioner` of a device says of a folder without a repository and without a place. */
const UNMAPPED_FOLDER = 'needs an explicit machine mapping';

/** One folder catalog and identity resolver for every device, including this computer. */
export function draftDeviceTarget({
    choice,
    catalog,
    referenceFolders = [],
    sourceFolders = [],
    sourceFolderId,
    folderId,
    info,
    referenceGitUrls,
    identities,
    isHidden,
    isPersonal = false,
}: {
    choice: DaemonMachineChoice;
    catalog: readonly BackendFolder[];
    referenceFolders?: readonly ProjectFolder[];
    sourceFolders?: readonly ProjectFolder[];
    sourceFolderId?: string | null;
    folderId?: string;
    info?: ProjectInfo;
    referenceGitUrls?: ReadonlyMap<string, string | null>;
    identities?: ReadonlyMap<string, string>;
    /** Whether the user hid the folder on the device, by any of its IDs. */
    isHidden?: (folderKeys: readonly string[]) => boolean;
    /** The Personal Space: every device has a personal folder of its own, which stands for the folders without a repository the device does not have. */
    isPersonal?: boolean;
}) {
    const native = choice.binding?.project.folders ?? [];
    const urls = new Map(info?.folders.map(folder => [folder.folderId, portableGitUrl(folder.remoteUrl)]));
    const backendIds = new Map<string, string>();
    for (const folder of native) {
        const id = resolveBackendFolderId(catalog, native, folder.id, urls, identities);
        if (id) backendIds.set(folder.id, id);
    }
    const names = folderNames(native);
    const folders = [...native];
    /** Folders the main one of the device stands for, so they are no choice of their own. */
    const inMain = new Set<string>();
    for (const folder of catalog) {
        if (![...backendIds.values()].includes(folder.id)) {
            if (isPersonal && !folder.git && native.length > 0) {
                inMain.add(folder.id);
                continue;
            }
            folders.push({ id: folder.id, path: folder.name });
            backendIds.set(folder.id, folder.id);
            urls.set(folder.id, folder.git?.url ?? null);
        }
    }
    // Before the catalog arrives, its source project's folders keep an explicit folder choice intact.
    if (!catalog.length) {
        const referenceNames = folderNames(referenceFolders);
        for (const [index, folder] of referenceFolders.entries()) {
            if (!folders.some(candidate => candidate.id === folder.id) && !names.includes(referenceNames[index]!))
                folders.push(folder);
            if (referenceGitUrls?.has(folder.id)) urls.set(folder.id, referenceGitUrls.get(folder.id) ?? null);
        }
    }
    const selectionFolders =
        folderId && referenceFolders.some(folder => folder.id === folderId) ? referenceFolders : sourceFolders;
    const source = selectionFolders.find(folder => folder.id === (folderId ?? sourceFolderId)) ?? selectionFolders[0];
    const sourceName = source ? folderNames(selectionFolders)[selectionFolders.indexOf(source)] : undefined;
    const sourceBackendId = source ? resolveBackendFolderId(catalog, selectionFolders, source.id) : undefined;
    const isInMain = Boolean((folderId && inMain.has(folderId)) || (sourceBackendId && inMain.has(sourceBackendId)));
    const selected =
        folders.find(folder => folder.id === folderId) ??
        (folderId ? undefined : folders.find(folder => folder.id === source?.id)) ??
        (sourceBackendId ? folders.find(folder => backendIds.get(folder.id) === sourceBackendId) : undefined) ??
        (sourceName ? folders.find((_, index) => folderNames(folders)[index] === sourceName) : undefined) ??
        (source && (sourceFolderId || folderId) && !isInMain ? undefined : folders[0]);
    const unprovisionedIds = new Set(
        folders.filter(folder => !native.some(candidate => candidate.id === folder.id)).map(folder => folder.id)
    );
    const noGitIds = new Set(
        isPersonal
            ? []
            : folders
                  .filter(folder => unprovisionedIds.has(folder.id) && urls.has(folder.id) && !urls.get(folder.id))
                  .map(folder => folder.id)
    );
    const hiddenIds = new Set(
        isHidden
            ? folders
                  .filter(({ id }) => {
                      const backendId = backendIds.get(id);
                      return isHidden(backendId && backendId !== id ? [id, backendId] : [id]);
                  })
                  .map(folder => folder.id)
            : []
    );
    return { folders, selected, backendIds, unprovisionedIds, noGitIds, hiddenIds };
}

/** Prepares a folder once, using the same identity and readiness rules on every daemon. */
export async function prepareDraftDeviceTarget({
    root,
    spaceProject,
    choice,
    sourceFolders,
    sourceFolderId,
    folderId,
    backendFolderId,
    auto,
    isCurrent,
    onTarget,
}: {
    root: RootStore;
    spaceProject: ProjectState;
    choice: DaemonMachineChoice;
    sourceFolders: readonly ProjectFolder[];
    sourceFolderId: string | null;
    folderId?: string;
    backendFolderId?: string;
    auto?: boolean;
    isCurrent: () => boolean;
    onTarget: (folder: ProjectFolder | undefined, name: string | undefined) => void;
}) {
    if (
        !choice.online ||
        choice.status === 'revoked' ||
        choice.status === 'offline' ||
        root.isRemovedDevice(choice.daemonId)
    )
        throw new Error(m.desktop_conversation_device_offline({ name: choice.name }));
    const resolve = (identities?: ReadonlyMap<string, string>) =>
        draftDeviceTarget({
            choice,
            catalog: [...(spaceProject.source?.folders.values() ?? [])],
            referenceFolders: spaceProject.project.folders,
            sourceFolders,
            sourceFolderId,
            folderId,
            identities,
            isPersonal: spaceProject.project.personal,
        });
    let target = resolve();
    const ready = () =>
        target.selected &&
        choice.binding?.state?.status === 'ready' &&
        !target.unprovisionedIds.has(target.selected.id);
    if (!ready() || backendFolderId) {
        await spaceProject.source?.ensureFoldersLoaded();
        if (!isCurrent()) return;
        const space = root.spaceForUiProject(spaceProject.id);
        const identities =
            choice.binding && root.backends && space
                ? await spaceFolderBindings(
                      root.backends,
                      space.backendId,
                      space.spaceId,
                      [...(spaceProject.source?.folders.values() ?? [])],
                      choice.binding.transport
                  )
                : undefined;
        if (!isCurrent()) return;
        target = resolve(identities);
    }
    onTarget(
        target.selected,
        target.selected ? folderNames(target.folders)[target.folders.indexOf(target.selected)] : undefined
    );
    if (ready() && !backendFolderId) return { binding: choice.binding!, folder: target.selected! };
    // This computer asks where to put its folders through the existing placement window.
    if (choice.isLocal) return { placement: true as const, target };
    let catalogId = backendFolderId ?? (target.selected && target.backendIds.get(target.selected.id));
    if (!catalogId && sourceFolders.length) {
        const sourceBinding = root
            .projectBindings(spaceProject.id)
            .find(
                binding =>
                    binding.project.folders === sourceFolders ||
                    binding.project.folders.some(folder => folder.id === sourceFolderId)
            );
        if (sourceBinding) await root.syncProjectFolders(sourceBinding.transport, sourceBinding.project.id);
        await spaceProject.source?.ensureFoldersLoaded({ force: true });
        if (!isCurrent()) return;
        target = resolve();
        catalogId = target.selected && target.backendIds.get(target.selected.id);
    }
    if (!target.selected && sourceFolders.length)
        throw new Error(m.desktop_conversation_couldn_t_prepare_this_machine());
    if (target.selected && target.noGitIds.has(target.selected.id))
        throw new Error(m.desktop_conversation_folder_no_git_remote());
    if ((!root.cloudOnly && auto) || (!catalogId && !root.cloudOnly && !spaceProject.project.personal)) {
        if (auto) return;
        throw new Error(m.desktop_conversation_couldn_t_prepare_this_machine());
    }
    const binding = await root
        .ensureSpaceMachine(spaceProject.id, choice.daemonId, catalogId ? [catalogId] : undefined)
        .catch(error => {
            // Only a device, or a server, from before the Personal Space could open on every device asks for this.
            if (spaceProject.project.personal && error instanceof Error && error.message.includes(UNMAPPED_FOLDER))
                throw new Error(m.desktop_personal_space_update_device({ device: choice.name }));
            throw error;
        });
    if (!isCurrent()) return;
    if (!binding) throw new Error(m.desktop_conversation_couldn_t_prepare_this_machine());
    const match = binding.ensuredFolders?.find(folder => folder.backendFolderId === catalogId);
    const resolved = draftDeviceTarget({
        choice: { ...choice, binding },
        catalog: [...(spaceProject.source?.folders.values() ?? [])],
        sourceFolders: target.folders,
        // A Personal Space without folders yet works in the main one of the device, whatever the folder it came from is called.
        sourceFolderId: spaceProject.project.personal && !catalogId ? undefined : target.selected?.id,
        folderId: match?.id,
        isPersonal: spaceProject.project.personal,
    });
    if (!resolved.selected || resolved.unprovisionedIds.has(resolved.selected.id))
        throw new Error(m.desktop_conversation_couldn_t_prepare_this_machine());
    return { binding, folder: resolved.selected };
}
