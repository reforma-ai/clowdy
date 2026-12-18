import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { ArrowUpRight, Edit, Plus } from '@clowdy/icons/14';
import { Github } from '@clowdy/icons/logo';

import { usePlaceTransport } from '../../../daemon/usePlaceTransport';
import { FolderList } from '../../../shell/FolderList';
import { useRootStore } from '../../../stores';
import { localOnlyHint } from '../../remote/remoteView';
import { isRemoteDaemon } from '../../remote/useRemoteMode';
import { openFolderSettings } from './FolderWorkspaceDialog';
import styles from './ProjectDetail.module.css';
import { locateFolderByDialog, saveSpaceFolders } from './projectActions';
import { type FolderView, folderViews, missingFolderNote, type RemoteLink, siteName } from './projectView';
import { openSpaceFoldersDialog } from './SpaceFoldersDialog';

import type { Project, ProjectInfo } from '@clowdy/protocol';

export interface ProjectFoldersProps {
    project: Project;
    info: ProjectInfo | undefined;
    /** The last read of `info` failed: what is shown may be out of date, or missing. */
    infoFailed: boolean;
}

/** The saved folders and their details. Membership and order are edited in the shared dialog. */
export function ProjectFolders({ project, info, infoFailed }: ProjectFoldersProps) {
    const root = useRootStore();
    const views = folderViews(project, info);
    const working = (info?.activeRuns ?? 0) > 0;

    return (
        <SettingsLayout.Section
            title={m.desktop_settings_copy_folders()}
            description={m.desktop_settings_project_folders_desc()}
        >
            <FolderList
                separateCards
                items={views}
                getKey={view => view.folder.id}
                getPath={view => view.folder.path}
                getName={view => view.name}
                renderDetails={view => <FolderState project={project} view={view} />}
                renderActions={view => (
                    <>
                        <LocateButton project={project} view={view} isDisabled={view.isMain && working} />
                        {view.remote && <RemoteButton remote={view.remote} />}
                        {!project.personal && <RenameFolderButton project={project} view={view} />}
                    </>
                )}
            />

            <SettingsLayout.ListActions>
                <Button
                    variant="filled"
                    color="contrast"
                    size="sm"
                    onPress={() =>
                        openSpaceFoldersDialog({
                            project,
                            transport: root.transportFor({ projectId: project.id }),
                            onSave: (paths, trash) => saveSpaceFolders(root, project, paths, trash),
                        })
                    }
                >
                    <Plus /> {m.desktop_settings_edit_space_folders_action()}
                </Button>
            </SettingsLayout.ListActions>

            {infoFailed && (
                <Text variant="sm" color="secondary" role="status">
                    {m.desktop_settings_project_folders_check_failed()}
                </Text>
            )}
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
