import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Spinner } from '@clowdy/components/Spinner';
import * as m from '@clowdy/i18n/messages';
import { Close } from '@clowdy/icons/12';
import { NO_PROJECT_ICON } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useRef, useState } from 'react';

import { ProjectIcon } from '../../../shared/ProjectIcon';
import { useProjectIcon, useRootStore } from '../../../stores';
import { SpaceBackendSection, SpaceSyncRow } from '../../backends';
import { LinkedPreferences } from '../../backends/LinkedPreferences';
import { SpaceTaskStorage } from '../../backends/SpaceTaskStorage';
import { isRemoteDaemon } from '../../remote/useRemoteMode';
import { useDraftField } from '../useDraftField';
import { SpaceAiMembers } from './AiMembersSection';
import styles from './ProjectDetail.module.css';
import { ProjectFolders } from './ProjectFolders';
import {
    removeProject,
    removeProjectIcon,
    renameProject,
    restoreFolderIcon,
    uploadProjectIcon,
} from './projectActions';

import type { Project, ProjectInfo } from '@clowdy/protocol';

export interface ProjectDetailProps {
    project: Project;
    info: ProjectInfo | undefined;
    /** The last read of `info` failed: what is shown may be out of date, or missing. */
    infoFailed: boolean;
}

/**
 * The blocks of the page of one project in Settings, which opens over the Projects page (its title and the line under it are the layer's,
 * in `ProjectsPage`): its name and icon, its folders with their git remotes, and removal of the space.
 */
export function ProjectDetail({ project, info, infoFailed }: ProjectDetailProps) {
    return (
        <>
            {project.personal ? (
                <SpaceBackendSection projectId={project.id} projectName={project.name} />
            ) : (
                <SettingsLayout.Section title="Space">
                    <SettingsLayout.Card divided>
                        <NameRow project={project} />
                        <SpaceSyncRow projectId={project.id} projectName={project.name} isPersonal={project.personal} />
                    </SettingsLayout.Card>
                </SettingsLayout.Section>
            )}

            <ProjectFolders project={project} info={info} infoFailed={infoFailed} />

            <SpaceAiMembers project={project} />

            <LinkedPreferences projectId={project.id} />

            <SpaceTaskStorage projectId={project.id} />

            {!project.personal && (
                <SettingsLayout.Section title={m.desktop_settings_copy_danger_zone()}>
                    <SettingsLayout.Card>
                        <RemoveRow project={project} info={info} />
                    </SettingsLayout.Card>
                </SettingsLayout.Section>
            )}
        </>
    );
}

/** Rename on blur or Enter; Escape puts the name back. The draft stays on screen until the daemon's own name arrives. */
function NameRow({ project }: { project: Project }) {
    const root = useRootStore();
    const { fieldProps } = useDraftField(project.name, async draft => {
        const name = draft.trim();

        if (!name || name === project.name) return true;

        // A refused name goes back to the saved one; an accepted one stays until the daemon's answer replaces the value.
        return !(await renameProject(root, project, name));
    });

    return (
        <SettingsLayout.Row
            title={m.desktop_settings_copy_name()}
            description={m.desktop_settings_extra_how_the_space_is_listed_in_clowdy()}
            controlWidth
        >
            <Input {...fieldProps} type="text" variant="bordered" className={styles.nameField}>
                <IconField slot="prefix" project={project} />
            </Input>
        </SettingsLayout.Row>
    );
}

/** The pictures an icon can be made of: whatever Chromium shows, an `.ico` and an SVG included. */
const ICON_FILES = 'image/png,image/jpeg,image/webp,image/gif,image/svg+xml,image/x-icon,.ico,.svg';

/**
 * The project's icon, the whole left side of the name field. A press picks a picture. While a picture shows (uploaded, or the main folder's
 * favicon), hovering shows a cross: an uploaded picture clears back to the favicon, and the favicon itself hides for the folder icon.
 */
const IconField = observer(function IconField({ project, slot }: { project: Project; slot?: string }) {
    const root = useRootStore();
    const file = useRef<HTMLInputElement>(null);
    const shown = useProjectIcon(project);
    const custom = project.settings.icon != null && project.settings.icon !== NO_PROJECT_ICON;
    const [uploading, setUploading] = useState(false);

    const upload = async (picked: File) => {
        setUploading(true);

        try {
            await uploadProjectIcon(root, project, picked);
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
            {shown && !uploading && (
                <button
                    type="button"
                    className={styles.reset}
                    aria-label={m.desktop_settings_copy_reset_icon()}
                    onClick={event => {
                        event.stopPropagation();
                        void (custom ? restoreFolderIcon(root, project) : removeProjectIcon(root, project));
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
    const offersTrash =
        window.desktop?.confirmSpaceFolderRemoval && !isRemoteDaemon(root.transportFor({ projectId: project.id }));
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
