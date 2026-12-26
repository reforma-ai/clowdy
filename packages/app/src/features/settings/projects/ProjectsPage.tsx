import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { SortableList } from '@clowdy/components/SortableList';
import { Switch } from '@clowdy/components/Switch';
import * as m from '@clowdy/i18n/messages';
import { Plus } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect, useMemo, useState } from 'react';

import { openAddProject } from '../../../shell/projectDialogs';
import { slotOfProject } from '../../../shell/projectSwitch';
import { useRootStore } from '../../../stores';
import { connectionName } from '../../backends/backendsView';
import { keyOf, type SharedSpace } from '../../backends/sharedSpaceDirectory';
import { useOrganizationDirectory } from '../organization/useDirectory';
import { ProjectDetail } from './ProjectDetail';
import { ProjectRow } from './ProjectRow';
import styles from './ProjectsPage.module.css';
import { openProject, removeProject, reorderProjects } from './projectActions';
import { projectNote } from './projectView';
import { useProjectsInfo } from './useProjectsInfo';
import { useSpaceAdmin } from './useSpaceAdmin';

/**
 * Settings > Spaces: one list of every Space of the user, those with folders on this computer first, and the page of the one that is open over it.
 */
export const ProjectsPage = observer(function ProjectsPage() {
    const root = useRootStore();
    const { info, failed } = useProjectsInfo();
    const { data: directory, reload } = useOrganizationDirectory(root.webAuth);
    const [showArchived, setShowArchived] = useState(false);

    const cloudConnection = root.webAuth
        ? root.backends?.connectionOfBackend(root.webAuth.session.backendId)
        : undefined;
    const archivedCloudChoices: SharedSpace[] =
        directory && cloudConnection
            ? directory.spaces
                  .filter(
                      space =>
                          space.archivedAt != null &&
                          (root.organizations.length < 2 ||
                              !root.activeOrganizationId ||
                              space.teamId === root.activeOrganizationId)
                  )
                  .map(space => ({ connection: cloudConnection, space }))
            : [];

    useEffect(() => {
        const targetSpaceId = root.ui.settingsOrganizationSpaceId;
        if (!targetSpaceId) return;
        const match =
            root.sharedSpaces.find(choice => choice.space.id === targetSpaceId) ??
            root.allSharedSpaces.find(choice => choice.space.id === targetSpaceId) ??
            (directory && cloudConnection
                ? (() => {
                      const s = directory.spaces.find(candidate => candidate.id === targetSpaceId);
                      return s ? { connection: cloudConnection, space: s } : undefined;
                  })()
                : undefined);
        if (match) {
            root.ui.setSettingsOrganizationSpace(null);
            if (match.space.archivedAt != null) setShowArchived(true);
            root.ui.openProjectSettings(keyOf(match), match.space.name);
        }
    }, [
        root.ui,
        root.ui.settingsOrganizationSpaceId,
        root.sharedSpaces,
        root.allSharedSpaces,
        directory,
        cloudConnection,
    ]);

    const openId = root.ui.settingsProjectId;
    const cloudChoices = [
        ...root.sharedSpaces,
        ...root.allSharedSpaces,
        ...(directory && cloudConnection
            ? directory.spaces.map(space => ({ connection: cloudConnection, space }))
            : []),
    ];
    const opened = openId ? cloudChoices.find(choice => keyOf(choice) === openId) : undefined;
    const localId =
        opened &&
        root.backends?.worker.links.find(
            link => link.backendId === opened.connection.backendId && link.spaceId === opened.space.id
        )?.projectId;
    // A Space opened while it was only in the account goes on as its project here once a folder of it is connected.
    const local = root.projects.find(project => project.id === (localId ?? openId));
    const link = local && root.backends?.linkOf(local.id);
    const choice =
        opened ??
        (link &&
            cloudChoices.find(
                ({ connection, space }) => connection.backendId === link.backendId && space.id === link.spaceId
            ));
    const selected = local ?? (opened && root.sharedProject(opened)) ?? (openId ? root.projectById(openId) : undefined);
    const admin = useSpaceAdmin(choice, directory, reload);
    const spaceKey = choice ? keyOf(choice) : selected?.id;
    const personal = root.projects.find(project => project.personal);
    const own = useMemo(() => root.projects.filter(project => !project.personal), [root.projects]);

    const note =
        choice?.space.archivedAt != null
            ? m.web_history_is_kept_new_work_is_paused_until_the_space_is_restored()
            : selected && projectNote(selected, info.get(selected.id));

    const remotes = (root.backends?.connected ?? []).filter(connection => !connection.ssh);
    const sharedNote = ({ connection, space }: SharedSpace) => {
        const teams = root.backends?.directories.get(connection.id)?.teams ?? directory?.organizations ?? [];
        return [
            teams.length > 1 && !space.personal && teams.find(team => team.id === space.teamId)?.name,
            remotes.length > 1 && connectionName(connection),
            !root.cloudOnly && space.archivedAt == null && m.desktop_space_not_here(),
        ]
            .filter(Boolean)
            .join(', ');
    };
    const sharedRow = (choice: SharedSpace) => {
        const project = root.sharedProject(choice);
        const isArchived = choice.space.archivedAt != null;
        return (
            <ProjectRow
                key={project.id}
                project={project}
                info={undefined}
                note={sharedNote(choice)}
                isArchived={isArchived}
                slot={isArchived ? undefined : slotOfProject(root.navigationProjects, project)}
                onManage={() => root.ui.openProjectSettings(project.id, project.name)}
                onOpen={isArchived ? undefined : () => openProject(root, project)}
            />
        );
    };

    return (
        <>
            <SettingsLayout.Pane paneKey={spaceKey}>
                {selected && spaceKey && (
                    <>
                        {note && <SettingsLayout.Intro>{note}</SettingsLayout.Intro>}
                        <ProjectDetail
                            project={selected}
                            spaceKey={spaceKey}
                            choice={choice}
                            admin={admin}
                            info={info.get(selected.id)}
                            infoFailed={failed && Boolean(local)}
                        />
                    </>
                )}
            </SettingsLayout.Pane>
            <SettingsLayout.Page description={m.desktop_settings_extra_organize_related_work_and_repositories()}>
                <div className={styles.list}>
                    {personal && (
                        <ProjectRow
                            project={personal}
                            info={info.get(personal.id)}
                            slot={slotOfProject(root.navigationProjects, personal)}
                            onManage={() => root.ui.openProjectSettings(personal.id)}
                            onOpen={() => openProject(root, personal)}
                        />
                    )}

                    {own.length === 0 ? (
                        !personal &&
                        root.sharedSpaces.length === 0 && (
                            <SettingsLayout.EmptyCard
                                label={m.desktop_settings_extra_no_spaces_yet()}
                                action={<AddProjectButton />}
                            />
                        )
                    ) : (
                        <SortableList
                            aria-label="Spaces"
                            items={own}
                            getKey={project => project.id}
                            getTextValue={project => project.name}
                            getDragHandleOptions={() => ({ variant: 'surface', edgeOffset: '10' })}
                            onChange={projects => void reorderProjects(root, projects)}
                        >
                            {project => (
                                <ProjectRow
                                    project={project}
                                    info={info.get(project.id)}
                                    slot={slotOfProject(root.navigationProjects, project)}
                                    onManage={() => root.ui.openProjectSettings(project.id)}
                                    onOpen={() => openProject(root, project)}
                                    onRemove={() => removeProject(root, project, info.get(project.id))}
                                />
                            )}
                        </SortableList>
                    )}
                    {root.sharedSpaces.map(sharedRow)}
                    {archivedCloudChoices.length > 0 && (
                        <>
                            <Switch className={styles.archived} isSelected={showArchived} onChange={setShowArchived}>
                                {m.web_show_archived()}
                            </Switch>
                            {showArchived && archivedCloudChoices.map(sharedRow)}
                        </>
                    )}
                </div>
            </SettingsLayout.Page>
        </>
    );
});

/** Add project…, the main action of the Projects page: the window puts it at the end of the title's line. */
export function AddProjectButton() {
    const root = useRootStore();

    return (
        <Button variant="filled" color="contrast" size="sm" onPress={() => openAddProject(root)}>
            <Plus />
            {m.desktop_add_space_action()}
        </Button>
    );
}
