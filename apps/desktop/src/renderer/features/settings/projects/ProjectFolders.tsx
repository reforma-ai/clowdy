import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';

import { useRootStore } from '../../../stores';
import { SpaceFoldersEditor } from './SpaceFoldersEditor';

import type { Project, ProjectInfo } from '@clowdy/protocol';

export interface ProjectFoldersProps {
    project: Project;
    info: ProjectInfo | undefined;
    /** The last read of `info` failed: what is shown may be out of date, or missing. */
    infoFailed: boolean;
}

export function ProjectFolders({ project, info, infoFailed }: ProjectFoldersProps) {
    const root = useRootStore();
    return (
        <SettingsLayout.Section
            title={m.desktop_settings_copy_folders()}
            description={m.desktop_settings_project_folders_desc()}
        >
            <SpaceFoldersEditor key={project.id} root={root} project={project} info={info} />
            {infoFailed && (
                <Text variant="sm" color="secondary" role="status">
                    {m.desktop_settings_project_folders_check_failed()}
                </Text>
            )}
        </SettingsLayout.Section>
    );
}
