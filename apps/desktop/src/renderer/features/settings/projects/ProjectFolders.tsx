import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { ArrowUpRight, Edit } from '@clowdy/icons/14';
import { Github } from '@clowdy/icons/logo';
import { useMemo, useState } from 'react';

import { usePlaceTransport } from '../../../daemon/usePlaceTransport';
import { FolderList } from '../../../shell/FolderList';
import { useRootStore } from '../../../stores';
import { localOnlyHint } from '../../remote/remoteView';
import { isRemoteDaemon } from '../../remote/useRemoteMode';
import { openFolderSettings } from './FolderWorkspaceDialog';
import styles from './ProjectDetail.module.css';
import { addFolders, locateFolderByDialog, removeFolder, reorderFolders } from './projectActions';
import { type FolderView, folderViews, missingFolderNote, type RemoteLink, siteName } from './projectView';

import type { SortableListDropContext } from '@clowdy/components/SortableList';
import type { Project, ProjectFolder, ProjectInfo } from '@clowdy/protocol';

export interface ProjectFoldersProps {
    project: Project;
    info: ProjectInfo | undefined;
    /** The last read of `info` failed: what is shown may be out of date, or missing. */
    infoFailed: boolean;
}

/** An order dragged on this page, shown until the daemon's own list (`base` no longer the project's) or its refusal arrives. */
interface DraggedOrder {
    base: readonly ProjectFolder[];
    folders: ProjectFolder[];
}

/**
 * The Folders block of a project's page, in the `FolderList` the Add project form has too: the folders in order, the first marked Main,
 * dragged into another order, removed one by one, and more added with Add folders… or cloned from an address with Clone repository…. Each shows that it is missing, with a Locate… button that moves it to
 * the place the person picks, and opens its git remote's page (Open in GitHub). A new main folder asks first and waits while agents of the
 * project work; anything else applies at once.
 * The personal space shows its one folder, which nobody changes, and has no worktrees to set up.
 */
export function ProjectFolders({ project, info, infoFailed }: ProjectFoldersProps) {
    const root = useRootStore();
    const [dragged, setDragged] = useState<DraggedOrder | null>(null);
    // A drop that is refused before it is sent: a new list puts the rows back where the drag moved them from.
    const [listKey, setListKey] = useState(0);
    const folders = dragged?.base === project.folders ? dragged.folders : project.folders;
    const views = useMemo(() => folderViews({ folders }, info), [folders, info]);
    const working = (info?.activeRuns ?? 0) > 0;
    const mainId = project.folders[0]?.id;

    if (project.personal) return <PersonalFolder project={project} views={views} />;

    const reorder = (next: FolderView[]) => {
        const order = next.map(view => view.folder);

        // `canDrop` keeps the main folder in place while agents work; a drop that got there anyway is put back.
        if (working && order[0]?.id !== mainId) {
            setListKey(key => key + 1);

            return;
        }

        const base = project.folders;

        setDragged({ base, folders: order });
        void reorderFolders(root, project, order).then(saved => {
            if (!saved) setDragged(current => (current?.base === base ? null : current));
        });
    };

    // While agents work, the main folder neither moves nor has another dropped above it.
    const keepsMain = ({ items: [source], target }: SortableListDropContext<FolderView>) =>
        source?.folder.id !== mainId && target?.folder.id !== mainId;

    return (
        <SettingsLayout.Section
            title={m.desktop_settings_copy_folders()}
            description={m.desktop_settings_project_folders_desc()}
        >
            <FolderList
                separateCards
                key={listKey}
                items={views}
                getKey={view => view.folder.id}
                getPath={view => view.folder.path}
                getName={view => view.name}
                renderDetails={view => <FolderState project={project} view={view} />}
                renderActions={view => (
                    <>
                        <LocateButton project={project} view={view} isDisabled={view.isMain && working} />
                        {view.remote && <RemoteButton remote={view.remote} />}
                        <RenameFolderButton project={project} view={view} />
                    </>
                )}
                // A project has at least one folder.
                onRemove={views.length > 1 ? view => removeFolder(root, project, view.folder, view.chats) : undefined}
                isRemoveDisabled={view => view.isMain && working}
                onReorder={reorder}
                canDrop={working ? keepsMain : undefined}
                onAdd={paths => void addFolders(root, project, paths)}
                transport={root.transportFor({ projectId: project.id })}
                useAddDialog
            />

            {infoFailed && (
                <Text variant="sm" color="secondary" role="status">
                    {m.desktop_settings_project_folders_check_failed()}
                </Text>
            )}
        </SettingsLayout.Section>
    );
}

/** The personal space's folder, where Clowdy keeps it: shown, never changed. */
function PersonalFolder({ project, views }: { project: Project; views: FolderView[] }) {
    return (
        <SettingsLayout.Section title={m.desktop_settings_copy_folder()}>
            <FolderList
                separateCards
                items={views}
                getKey={view => view.folder.id}
                getPath={view => view.folder.path}
                getName={view => view.name}
                renderDetails={view => <FolderState project={project} view={view} />}
                renderActions={view => view.remote && <RemoteButton remote={view.remote} />}
            />
        </SettingsLayout.Section>
    );
}

/** Under a folder's path: that it is missing, or else a git remote that has no page to open. */
function FolderState({ project, view }: { project: Project; view: FolderView }) {
    if (view.missing)
        return (
            <Text variant="sm" color="warning">
                {missingFolderNote(project, view.isMain)}
            </Text>
        );

    return view.remote && !view.remote.href ? (
        <Text variant="sm" color="secondary" className={styles.value}>
            {view.remote.text}
        </Text>
    ) : null;
}

/**
 * For a folder that is gone from the disk: asks where it is now and moves the folder there, so its chats stay with it (`locateFolderByDialog`). Nothing for a folder that is
 * there, or in a window with no folder dialog. The main folder waits while agents work, as the page says under the list.
 */
function LocateButton({ project, view, isDisabled }: { project: Project; view: FolderView; isDisabled: boolean }) {
    const root = useRootStore();
    const transport = usePlaceTransport();

    if (!view.missing) return null;

    // The dialog picks a folder of this computer, not of the server the project's folders are on.
    if (isRemoteDaemon(transport))
        return (
            <Button variant="filling" color="secondary" size="sm" isDisabled disabledReason={localOnlyHint()}>
                {m.desktop_connections_locate()}
            </Button>
        );

    if (!window.desktop?.chooseDirectories) return null;

    return (
        <Tooltip content={m.desktop_settings_project_folder_pick()}>
            <Button
                variant="filling"
                color="secondary"
                size="sm"
                aria-label={m.desktop_settings_project_locate_folder({ name: view.name })}
                isDisabled={isDisabled}
                onPress={() => void locateFolderByDialog(root, project, view.folder)}
            >
                {m.desktop_connections_locate()}
            </Button>
        </Tooltip>
    );
}

function RenameFolderButton({ project, view }: { project: Project; view: FolderView }) {
    const root = useRootStore();

    return (
        <Tooltip content={m.desktop_settings_project_folder_rename()}>
            <Button
                variant="filling"
                color="secondary"
                size="sm"
                iconOnly
                aria-label={m.desktop_settings_project_rename_named_folder({ name: view.name })}
                onPress={() =>
                    openFolderSettings({
                        root,
                        projectId: project.id,
                        folderId: view.folder.id,
                        name: view.name,
                        section: 'name',
                    })
                }
            >
                <Edit />
            </Button>
        </Tooltip>
    );
}

/** The `origin` remote's page, when it names a repository on a web host: Open in GitHub, with the repository on hover. */
function RemoteButton({ remote }: { remote: RemoteLink }) {
    if (!remote.href) return null;

    const site = siteName(remote.href);

    return (
        <Tooltip content={remote.text}>
            <Button variant="filling" color="secondary" size="sm" href={remote.href} target="_blank" rel="noreferrer">
                {site === 'GitHub' ? <Github size={14} /> : <ArrowUpRight />}
                {`Open in ${site}`}
            </Button>
        </Tooltip>
    );
}
