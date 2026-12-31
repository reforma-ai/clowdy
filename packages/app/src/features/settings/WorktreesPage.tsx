import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { Separator } from '@clowdy/components/Separator';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';

import { ProjectIcon } from '../../shared/ProjectIcon';
import { useRootStore } from '../../stores';
import { devicePreferences } from '../../stores/devicePreferences';
import { FolderWorktreesList } from '../worktrees';
import { DeviceSettingsSection } from './SettingsDaemonScope';
import { WorktreeCleanupRow } from './WorktreeCleanupRow';
import { WorktreeDefaultsCard } from './WorktreeDefaultsCard';
import { WorktreeStartRow } from './WorktreeStartRow';

import type { ProjectId } from '@clowdy/protocol';

export const WorktreesPage = observer(function WorktreesPage({
    headerTarget,
    footerTarget,
}: {
    headerTarget: HTMLElement | null;
    footerTarget: HTMLElement | null;
}) {
    const root = useRootStore();
    const { ui } = root;
    const target = ui.settingsWorktreeTarget;
    const [picked, setPicked] = useState<{ projectId: ProjectId; daemonId: string }>();
    const currentId = target?.projectId ?? root.activePlaceBinding()?.project.id ?? root.selectedProjectId;
    // A Space may have checkouts on each device, and a copied data folder gives two devices the same project ID: a choice is a project on a device.
    const projects = [root.daemons.primaryId, ...root.enrolled.keys()].flatMap(daemonId =>
        root
            .projectsFor(root.daemons.transportOf(daemonId))
            .filter(project => project.folders.length > 0)
            .map(project => ({ key: `${daemonId}\0${project.id}`, daemonId, project }))
    );
    const choices = projects.map(choice => {
        const { key, daemonId, project } = choice;
        const showDevice =
            daemonId !== root.daemons.primaryId ||
            projects.some(other => other.key !== key && other.project.name === project.name);
        return {
            ...choice,
            id: key,
            label: showDevice ? `${project.name} (${root.daemonLabel(daemonId)})` : project.name,
        };
    });
    const currentDaemonId =
        picked && picked.projectId === currentId ? picked.daemonId : root.resolveDaemonId({ projectId: currentId });
    const chosen =
        choices.find(({ project, daemonId }) => project.id === currentId && daemonId === currentDaemonId) ??
        choices.find(({ project }) => project.id === currentId) ??
        choices.find(({ project }) => !project.personal) ??
        choices[0];
    const project = chosen?.project;
    return (
        <SettingsLayout.Page
            description={m.desktop_settings_extra_set_worktree_defaults_and_manage_checkouts_by_space()}
        >
            <WorktreeDefaultsCard />

            <DeviceSettingsSection isShared={devicePreferences.isShared}>
                <WorktreeStartRow />
                <WorktreeCleanupRow />
            </DeviceSettingsSection>

            <Separator spacing={0} />

            <SettingsLayout.Section
                searchId="worktrees.spaces"
                title={m.desktop_settings_extra_spaces_and_folders()}
                description={m.desktop_settings_extra_choose_a_space_to_manage_its_worktrees_and_set_up_individual_folders()}
                gap="xxl"
                action={
                    project && (
                        <Select
                            aria-label="Space"
                            size="sm"
                            icon={<ProjectIcon project={project} />}
                            items={choices}
                            selectedKey={chosen.id}
                            onSelectionChange={(key: unknown) => {
                                const next = choices.find(candidate => candidate.id === key);
                                if (!next) return;
                                setPicked({ projectId: next.project.id, daemonId: next.daemonId });
                                ui.setSettingsWorktreeTarget(next.project.id);
                            }}
                        >
                            {item => (
                                <ListBoxItem
                                    id={item.id}
                                    text={item.label}
                                    icon={<ProjectIcon project={item.project} />}
                                />
                            )}
                        </Select>
                    )
                }
            >
                {project ? (
                    <FolderWorktreesList
                        key={chosen.id}
                        project={project}
                        daemonId={chosen.daemonId}
                        headerTarget={headerTarget}
                        footerTarget={footerTarget}
                        targetFolderId={target?.projectId === project.id ? target.folderId : undefined}
                    />
                ) : (
                    <SettingsLayout.EmptyCard label={m.desktop_settings_extra_no_spaces_with_folders()} />
                )}
            </SettingsLayout.Section>
        </SettingsLayout.Page>
    );
});
