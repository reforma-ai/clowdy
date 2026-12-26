import { Button } from '@clowdy/components/Button';
import { CopyButton } from '@clowdy/components/CopyButton';
import { Input } from '@clowdy/components/Input';
import { ListBoxItem } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Spinner } from '@clowdy/components/Spinner';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Close } from '@clowdy/icons/12';
import { NO_PROJECT_ICON } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useRef, useState } from 'react';

import { ProjectIcon } from '../../../shared/ProjectIcon';
import { useProjectIcon, useRootStore } from '../../../stores';
import { backends, SpaceSyncRow, spaceSyncStatus } from '../../backends';
import { LinkedPreferences } from '../../backends/LinkedPreferences';
import { AdministrationRow, SharedPreferences } from '../../backends/SharedPreferences';
import { SpaceTaskStorage, TaskStorageSettings } from '../../backends/SpaceTaskStorage';
import { useDraftField } from '../useDraftField';
import { SharedAiMembers, SpaceAiMembers } from './AiMembersSection';
import styles from './ProjectDetail.module.css';
import { ProjectFolders } from './ProjectFolders';
import {
    isOnlyHere,
    removeProject,
    removeProjectIcon,
    renameProject,
    restoreFolderIcon,
    uploadProjectIcon,
} from './projectActions';

import type { Project, ProjectInfo } from '@clowdy/protocol';
import type { SharedSpace } from '../../backends/sharedSpaceDirectory';
import type { SpaceAdmin } from './useSpaceAdmin';

export interface ProjectDetailProps {
    project: Project;
    /** Names the Space for as long as its page is open: its project gets another id once its first folder is connected. */
    spaceKey: string;
    /** The Space of the account the project is, whether or not it has folders on this computer. Absent for a project that is only here. */
    choice?: SharedSpace;
    admin?: SpaceAdmin;
    info: ProjectInfo | undefined;
    /** The last read of `info` failed: what is shown may be out of date, or missing. */
    infoFailed: boolean;
}

/**
 * The page of one Space in Settings, which opens over the list of Spaces (its title and the line under it are the layer's, in `ProjectsPage`). It is one page for every Space:
 * one of this computer and one that is so far only in the account differ in what can be changed, not in how the page is made.
 */
export const ProjectDetail = observer(function ProjectDetail({
    project,
    spaceKey,
    choice,
    admin,
    info,
    infoFailed,
}: ProjectDetailProps) {
    const root = useRootStore();
    const local = root.projects.some(candidate => candidate.id === project.id);
    const onlyHere = local && !choice && isOnlyHere(root, project);
    const isUnsynced = local && backends.available && !spaceSyncStatus(backends, project.id).isSyncedRemote;
    const movable = admin && choice && !project.personal && admin.organizations.length > 1;

    return (
        <>
            {(!project.personal || choice || isUnsynced) && (
                <SettingsLayout.Section title="Space" action={choice && <SpaceId id={choice.space.id} />}>
                    {(!project.personal || isUnsynced) && (
                        <SettingsLayout.Card divided>
                            {!project.personal &&
                                (local ? (
                                    <LocalNameRow project={project} />
                                ) : (
                                    <SharedNameRow project={project} choice={choice} admin={admin} />
                                ))}
                            {movable && <OrganizationRow choice={choice} admin={admin} />}
                            {isUnsynced && <SpaceSyncRow projectId={project.id} projectName={project.name} />}
                            {!project.personal && <ShownHereRow project={project} />}
                        </SettingsLayout.Card>
                    )}
                </SettingsLayout.Section>
            )}

            {!root.cloudOnly && (
                <ProjectFolders spaceKey={spaceKey} project={project} info={info} infoFailed={infoFailed} />
            )}

            {choice ? (
                <SharedAiMembers connection={choice.connection} spaceId={choice.space.id} />
            ) : (
                <SpaceAiMembers project={project} />
            )}
            {local ? (
                <SpaceTaskStorage projectId={project.id} />
            ) : (
                choice && (
                    <TaskStorageSettings key={spaceKey} connectionId={choice.connection.id} spaceId={choice.space.id} />
                )
            )}

            {!project.personal && (onlyHere || admin) ? (
                <SettingsLayout.Section title={m.desktop_settings_copy_danger_zone()}>
                    <SettingsLayout.Card divided>
                        {choice && <AdministrationRow choice={choice} />}
                        {admin && <DeleteRow project={project} admin={admin} />}
                        {onlyHere && <RemoveRow project={project} info={info} />}
                    </SettingsLayout.Card>
                </SettingsLayout.Section>
            ) : choice ? (
                <SharedPreferences choice={choice} />
            ) : (
                <LinkedPreferences projectId={project.id} />
            )}
        </>
    );
});

function LocalNameRow({ project }: { project: Project }) {
    const root = useRootStore();
    const hasUpload = project.settings.icon != null && project.settings.icon !== NO_PROJECT_ICON;

    return (
        <NameRow
            project={project}
            onRename={name => renameProject(root, project, name)}
            onUpload={file => uploadProjectIcon(root, project, file)}
            onReset={() => (hasUpload ? restoreFolderIcon(root, project) : removeProjectIcon(root, project))}
        />
    );
}

function SharedNameRow({ project, choice, admin }: { project: Project; choice?: SharedSpace; admin?: SpaceAdmin }) {
    if (!admin)
        return (
            <SettingsLayout.Row
                title={m.desktop_settings_copy_name()}
                description={m.desktop_settings_extra_how_the_space_is_listed_in_clowdy()}
            >
                <span className={styles.sharedName}>
                    <ProjectIcon project={project} size={20} />
                    <Text variant="sm" truncate>
                        {project.name}
                    </Text>
                </span>
            </SettingsLayout.Row>
        );
    return (
        <NameRow
            project={project}
            onRename={name => admin.update({ name })}
            onUpload={admin.uploadIcon}
            onReset={choice?.space.iconUpdatedAt != null ? admin.resetIcon : undefined}
        />
    );
}

interface NameActions {
    onRename: (name: string) => Promise<boolean>;
    onUpload: (file: File) => Promise<boolean>;
    /** Absent while there is no picture to take away. */
    onReset?: () => Promise<boolean>;
}

/** Rename on blur or Enter; Escape puts the name back. The draft stays on screen until the saved name arrives. */
function NameRow({ project, onRename, onUpload, onReset }: { project: Project } & NameActions) {
    const { fieldProps } = useDraftField(project.name, async draft => {
        const name = draft.trim();

        if (!name || name === project.name) return true;

        // A refused name goes back to the saved one; an accepted one stays until the answer replaces the value.
        return !(await onRename(name));
    });

    return (
        <SettingsLayout.Row
            title={m.desktop_settings_copy_name()}
            description={m.desktop_settings_extra_how_the_space_is_listed_in_clowdy()}
            controlWidth
        >
            <Input
                {...fieldProps}
                type="text"
                aria-label={m.web_space_name()}
                maxLength={200}
                variant="bordered"
                className={styles.nameField}
            >
                <IconField slot="prefix" project={project} onUpload={onUpload} onReset={onReset} />
            </Input>
        </SettingsLayout.Row>
    );
}

function OrganizationRow({ choice: { space }, admin }: { choice: SharedSpace; admin: SpaceAdmin }) {
    return (
        <SettingsLayout.Row
            title={m.desktop_connections_team()}
            description={m.desktop_space_organization_description()}
            controlWidth
        >
            <Select
                aria-label={m.desktop_connections_team()}
                selectedKey={space.teamId}
                items={admin.organizations}
                isDisabled={admin.pending}
                onSelectionChange={(key: unknown) => {
                    const target = admin.organizations.find(org => org.id === key);
                    if (!target || target.id === space.teamId) return;
                    openConfirmModal({
                        title: m.desktop_space_move_title({ name: space.name, organization: target.name }),
                        message: m.desktop_space_move_message({ organization: target.name }),
                        confirmLabel: m.desktop_space_move_confirm(),
                        destructive: true,
                        onConfirm: async () => void (await admin.update({ targetTeamId: target.id })),
                    });
                }}
            >
                {org => (
                    <ListBoxItem id={org.id} textValue={org.name}>
                        {org.name}
                    </ListBoxItem>
                )}
            </Select>
        </SettingsLayout.Row>
    );
}

/** The Space's ID, for the command line and support. */
function SpaceId({ id }: { id: string }) {
    return (
        <span className={styles.spaceId}>
            <Text variant="code" color="secondary" truncate>
                {m.desktop_space_id_value({ id })}
            </Text>
            <CopyButton value={id} variant="transparent" size="xs" aria-label={m.web_space_id()} />
        </span>
    );
}

/** Whether the Space is in the lists of this device. It says nothing about the account, so everyone has it. */
const ShownHereRow = observer(function ShownHereRow({ project }: { project: Project }) {
    const root = useRootStore();

    return (
        <SettingsLayout.Row title={m.desktop_space_show_here()} description={m.desktop_space_show_here_description()}>
            <Switch
                aria-label={m.desktop_space_show_here()}
                isSelected={!root.isSpaceHidden(project)}
                onChange={shown => root.setSpaceHidden(project, !shown)}
            />
        </SettingsLayout.Row>
    );
});

function DeleteRow({ project, admin }: { project: Project; admin: SpaceAdmin }) {
    return (
        <SettingsLayout.Row title={m.desktop_space_delete()} description={m.desktop_space_delete_description()}>
            <Button
                color="danger"
                size="sm"
                isDisabled={admin.pending}
                onPress={() =>
                    openConfirmModal({
                        title: m.desktop_space_delete_title({ name: project.name }),
                        message: m.desktop_space_delete_message(),
                        confirmLabel: m.desktop_space_delete(),
                        confirmText: project.name,
                        errorIn: 'dialog',
                        destructive: true,
                        onConfirm: admin.remove,
                    })
                }
            >
                {m.desktop_space_delete()}
            </Button>
        </SettingsLayout.Row>
    );
}

/** The pictures an icon can be made of: whatever Chromium shows, an `.ico` and an SVG included. */
const ICON_FILES = 'image/png,image/jpeg,image/webp,image/gif,image/svg+xml,image/x-icon,.ico,.svg';

/**
 * The project's icon, the whole left side of the name field. A press picks a picture. While a picture shows (uploaded, or the main folder's
 * favicon), hovering shows a cross: an uploaded picture clears back to the favicon, and the favicon itself hides for the folder icon.
 */
const IconField = observer(function IconField({
    project,
    slot,
    onUpload,
    onReset,
}: { project: Project; slot?: string } & Pick<NameActions, 'onUpload' | 'onReset'>) {
    const file = useRef<HTMLInputElement>(null);
    const shown = useProjectIcon(project);
    const [uploading, setUploading] = useState(false);

    const upload = async (picked: File) => {
        setUploading(true);

        try {
            await onUpload(picked);
        } finally {
            setUploading(false);
        }
    };

    return (
        <span slot={slot} className={styles.iconSlot} onClick={event => event.stopPropagation()}>
            <input
                ref={file}
                type="file"
                accept={ICON_FILES}
                className={styles.file}
                aria-label={m.desktop_settings_copy_space_icon_file()}
                onChange={() => {
                    const picked = file.current?.files?.[0];

                    if (!picked || !file.current) return;

                    file.current.value = '';
                    void upload(picked);
                }}
            />
            <button
                type="button"
                className={styles.choose}
                aria-label={m.desktop_settings_copy_choose_icon()}
                disabled={uploading}
                onClick={() => file.current?.click()}
            >
                {uploading ? <Spinner size="xs" /> : <ProjectIcon project={project} size={20} />}
            </button>
            {shown && onReset && !uploading && (
                <button
                    type="button"
                    className={styles.reset}
                    aria-label={m.desktop_settings_copy_reset_icon()}
                    onClick={event => {
                        event.stopPropagation();
                        void onReset();
                    }}
                >
                    <Close width={8} height={8} />
                </button>
            )}
        </span>
    );
});

function RemoveRow({ project, info }: { project: Project; info: ProjectInfo | undefined }) {
    const root = useRootStore();
    const [pending, setPending] = useState(false);
    const working = (info?.activeRuns ?? 0) > 0;
    const binding = root.workspaceBindingFor(project.id);
    const offersTrash =
        window.desktop?.confirmSpaceFolderRemoval && (binding.capabilities?.localFilesystem ?? binding.isLocal);
    const description = offersTrash
        ? m.desktop_settings_project_remove({ name: project.name })
        : project.folders.length === 1
          ? m.desktop_settings_project_remove_one_folder({ name: project.name })
          : m.desktop_settings_project_remove_many_folders({ name: project.name });

    return (
        <SettingsLayout.Row title={m.desktop_settings_copy_remove_space()} description={description}>
            <Button
                color="danger"
                size="sm"
                isDisabled={working}
                isPending={pending}
                disabledReason={working ? m.desktop_space_agents_working() : undefined}
                onPress={() => {
                    setPending(true);
                    void removeProject(root, project, info).finally(() => setPending(false));
                }}
            >
                {m.desktop_settings_copy_remove_space()}
            </Button>
        </SettingsLayout.Row>
    );
}
