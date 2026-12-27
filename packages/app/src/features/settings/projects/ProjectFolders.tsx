import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';

import { useRootStore } from '../../../stores';
import { SpaceFoldersEditor } from './SpaceFoldersEditor';

import type { Project, ProjectInfo } from '@clowdy/protocol';

export interface ProjectFoldersProps {
    /** Keeps the editor in place when the Space's first folder gives it a project here (`ProjectDetail`). */
    spaceKey: string;
    project: Project;
    info: ProjectInfo | undefined;
    /** The last read of `info` failed: what is shown may be out of date, or missing. */
    infoFailed: boolean;
}

export function ProjectFolders({ spaceKey, project, info, infoFailed }: ProjectFoldersProps) {
    const root = useRootStore();
    return (
        <SpaceFoldersEditor
            key={spaceKey}
            root={root}
            project={project}
            info={info}
            // The rest of the page is of this computer's project when it has one.
            initialDaemonId={root.projects.some(({ id }) => id === project.id) ? root.daemons.primaryId : undefined}
            frame={(device, content) => (
                <SettingsLayout.Section
                    title={m.desktop_settings_copy_folders()}
                    description={m.desktop_settings_project_folders_desc()}
                    action={device}
                >
                    {content}
                    {infoFailed && (
                        <Text variant="sm" color="secondary" role="status">
                            {m.desktop_settings_project_folders_check_failed()}
                        </Text>
                    )}
                </SettingsLayout.Section>
            )}
        />
    );
}
