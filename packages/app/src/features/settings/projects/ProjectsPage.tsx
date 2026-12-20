import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { SortableList } from '@clowdy/components/SortableList';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Plus } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect, useMemo, useState } from 'react';

import { CardRow } from '../../../shared/CardRow';
import { ProjectIcon } from '../../../shared/ProjectIcon';
import { openAddProject } from '../../../shell/projectDialogs';
import { slotOfProject } from '../../../shell/projectSwitch';
import { useRootStore } from '../../../stores';
import { connectionName } from '../../backends/backendsView';
import { SharedPreferences } from '../../backends/SharedPreferences';
import { TaskStorageSettings } from '../../backends/SpaceTaskStorage';
import { keyOf, type SharedSpace } from '../../backends/sharedSpaceDirectory';
import { SpaceAdminPane } from '../organization/SpaceAdminPane';
import { useOrganizationDirectory } from '../organization/useDirectory';
import { SharedAiMembers } from './AiMembersSection';
import { ProjectDetail } from './ProjectDetail';
import { ProjectRow } from './ProjectRow';
import styles from './ProjectsPage.module.css';
import { openProject, removeProject, reorderProjects } from './projectActions';
import { projectNote } from './projectView';
import { useProjectsInfo } from './useProjectsInfo';

const CloudSpaceAdmin = observer(function CloudSpaceAdmin({ choice }: { choice: SharedSpace }) {
    const root = useRootStore();
    const { data, error, reload } = useOrganizationDirectory(root.webAuth);
    const webAuth = root.webAuth;

    if (
        !webAuth ||
        choice.connection.backendId !== webAuth.session.backendId ||
        (choice.connection.user?.id && choice.connection.user.id !== webAuth.session.userId)
    ) {
        return <SharedAiMembers connection={choice.connection} spaceId={choice.space.id} />;
    }

    if (error) {
        return <SharedAiMembers connection={choice.connection} spaceId={choice.space.id} />;
    }

    const org = data?.organizations.find(item => item.id === choice.space.teamId);
    const space = data?.spaces.find(item => item.id === choice.space.id);
    if (!space || !org) return null;

    return (
        <SpaceAdminPane
            webAuth={webAuth}
            space={space}
            admin={org.role === 'admin'}
            organizations={data?.organizations}
            connectionId={choice.connection.id}
            wrapPage={false}
            onRefresh={reload}
        />
    );
});

/**
 * Settings > Spaces: active local & cloud Spaces, Space details, and archived cloud Spaces.
 */
export const ProjectsPage = observer(function ProjectsPage() {
    const root = useRootStore();
    const { info, failed } = useProjectsInfo();
    const { data: directory } = useOrganizationDirectory(root.webAuth);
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

    const selected = root.ui.settingsProjectId ? root.projectById(root.ui.settingsProjectId) : undefined;
    const shared =
        root.sharedSpaces.find(choice => keyOf(choice) === root.ui.settingsProjectId) ??
        archivedCloudChoices.find(choice => keyOf(choice) === root.ui.settingsProjectId) ??
        root.allSharedSpaces.find(choice => keyOf(choice) === root.ui.settingsProjectId) ??
        (directory && cloudConnection && root.ui.settingsProjectId
            ? (() => {
                  const found = directory.spaces.find(
                      space => keyOf({ connection: cloudConnection, space }) === root.ui.settingsProjectId
                  );
                  return found ? { connection: cloudConnection, space: found } : undefined;
              })()
            : undefined);
    const personal = root.projects.find(project => project.personal);
    const own = useMemo(() => root.projects.filter(project => !project.personal), [root.projects]);

    const note = selected && projectNote(selected, info.get(selected.id));

    const cloudSubtitle = (choice: SharedSpace) => {
        const teams = root.backends?.directories.get(choice.connection.id)?.teams ?? directory?.organizations ?? [];
        const orgCount = teams.length;
        const orgName =
            orgCount > 1 && !choice.space.personal
                ? teams.find(team => team.id === choice.space.teamId)?.name
                : undefined;
        if (root.cloudOnly) return orgName;
        return [orgName, connectionName(choice.connection)].filter(Boolean).join(', ');
    };

    const displayedCloudSpaces = showArchived ? [...root.sharedSpaces, ...archivedCloudChoices] : root.sharedSpaces;

    return (
        <>
            <SettingsLayout.Pane paneKey={selected?.id ?? (shared && keyOf(shared))}>
                {shared && (
                    <>
                        {!root.cloudOnly && (
                            <SettingsLayout.Intro>{connectionName(shared.connection)}</SettingsLayout.Intro>
                        )}
                        {root.webAuth ? (
                            <CloudSpaceAdmin choice={shared} />
                        ) : (
                            <SharedAiMembers connection={shared.connection} spaceId={shared.space.id} />
                        )}
                        {!shared.space.archivedAt && <SharedPreferences choice={shared} />}
                        {!shared.space.archivedAt && (
                            <TaskStorageSettings
                                key={keyOf(shared)}
                                connectionId={shared.connection.id}
                                spaceId={shared.space.id}
                            />
                        )}
                    </>
                )}
                {selected && (
                    <>
                        {note && <SettingsLayout.Intro>{note}</SettingsLayout.Intro>}
                        <ProjectDetail project={selected} info={info.get(selected.id)} infoFailed={failed} />
                    </>
                )}
            </SettingsLayout.Pane>
            <SettingsLayout.Page description={m.desktop_settings_extra_organize_related_work_and_repositories()}>
                <div className={styles.list}>
                    {personal && (
                        <ProjectRow
                            project={personal}
                            info={info.get(personal.id)}
                            slot={slotOfProject(root.projects, personal)}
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
                                    slot={slotOfProject(root.projects, project)}
                                    onManage={() => root.ui.openProjectSettings(project.id)}
                                    onOpen={() => openProject(root, project)}
                                    onRemove={() => removeProject(root, project, info.get(project.id))}
                                />
                            )}
                        </SortableList>
                    )}
                    {(displayedCloudSpaces.length > 0 || archivedCloudChoices.length > 0 || showArchived) && (
                        <SettingsLayout.Section
                            title="Cloud Spaces"
                            action={
                                root.webAuth && (archivedCloudChoices.length > 0 || showArchived) ? (
                                    <Switch isSelected={showArchived} onChange={setShowArchived}>
                                        {m.web_show_archived()}
                                    </Switch>
                                ) : undefined
                            }
                        >
                            <div className={styles.list}>
                                {displayedCloudSpaces.map(choice => {
                                    const subtitle = cloudSubtitle(choice);
                                    return (
                                        <CardRow
                                            key={keyOf(choice)}
                                            icon={<ProjectIcon project={root.sharedProject(choice)} size={20} />}
                                            title={
                                                <Text variant="md" weight="medium" truncate>
                                                    {choice.space.name}
                                                </Text>
                                            }
                                            marks={
                                                choice.space.archivedAt != null ? (
                                                    <Chip tone="neutral" size="xs">
                                                        {m.web_archived()}
                                                    </Chip>
                                                ) : undefined
                                            }
                                            actions={
                                                <Button
                                                    variant="bordered"
                                                    color="secondary"
                                                    size="sm"
                                                    aria-label={`Configure ${choice.space.name} on ${connectionName(choice.connection)}`}
                                                    onPress={() =>
                                                        root.ui.openProjectSettings(keyOf(choice), choice.space.name)
                                                    }
                                                >
                                                    {m.desktop_settings_delegation_configure()}
                                                </Button>
                                            }
                                        >
                                            {subtitle && (
                                                <Text variant="sm" color="secondary" truncate>
                                                    {subtitle}
                                                </Text>
                                            )}
                                        </CardRow>
                                    );
                                })}
                            </div>
                        </SettingsLayout.Section>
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
