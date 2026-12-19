import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { SortableList } from '@clowdy/components/SortableList';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Plus, Server } from '@clowdy/icons/14';
import { useMemo } from 'react';

import { CardRow } from '../../../shared/CardRow';
import { openAddProject } from '../../../shell/projectDialogs';
import { slotOfProject } from '../../../shell/projectSwitch';
import { useRootStore } from '../../../stores';
import { connectionName } from '../../backends/backendsView';
import { SharedPreferences } from '../../backends/SharedPreferences';
import { SpaceBackendSection, SpaceSyncRow, spaceSyncStatus } from '../../backends/SpaceBackendSection';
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

function CloudSpaceAdmin({ choice }: { choice: SharedSpace }) {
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
            wrapPage={false}
            onRefresh={reload}
        />
    );
}

/**
 * Settings > Projects: the personal space, pinned, and the person's projects, which a grip drags into the order of the project menu. A row
 * opens the page of that project over the list, which stays under it as it was, until the link back in the path of the title is used (the window holds the path:
 * `SettingsWindow` gives the layout the project as its stack). The window puts `AddProjectButton` at the end of the title's line.
 */
export function ProjectsPage() {
    const root = useRootStore();
    const { info, failed } = useProjectsInfo();
    const selected = root.ui.settingsProjectId ? root.projectById(root.ui.settingsProjectId) : undefined;
    const shared = root.sharedSpaces.find(choice => keyOf(choice) === root.ui.settingsProjectId);
    const personal = root.projects.find(project => project.personal);
    const own = useMemo(() => root.projects.filter(project => !project.personal), [root.projects]);
    const extraEnrolled = root.extraEnrolledProjects ?? [];

    const note = selected && projectNote(selected, info.get(selected.id));

    return (
        <>
            <SettingsLayout.Pane paneKey={selected?.id ?? (shared && keyOf(shared))}>
                {shared && (
                    <>
                        <SettingsLayout.Intro>{connectionName(shared.connection)}</SettingsLayout.Intro>
                        {root.webAuth ? (
                            <CloudSpaceAdmin choice={shared} />
                        ) : (
                            <SharedAiMembers connection={shared.connection} spaceId={shared.space.id} />
                        )}
                        <SharedPreferences choice={shared} />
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
                    {extraEnrolled.map(project => (
                        <ProjectRow
                            key={project.id}
                            project={project}
                            info={info.get(project.id)}
                            slot={slotOfProject(root.navigationProjects, project)}
                            onManage={() => root.ui.openProjectSettings(project.id)}
                            onOpen={() => openProject(root, project)}
                            onRemove={() => removeProject(root, project, info.get(project.id))}
                        />
                    ))}
                    {root.sharedSpaces.map(choice => (
                        <CardRow
                            key={keyOf(choice)}
                            icon={<Server />}
                            title={
                                <Text variant="md" weight="medium" truncate>
                                    {choice.space.name}
                                </Text>
                            }
                            actions={
                                <Button
                                    variant="bordered"
                                    color="secondary"
                                    size="sm"
                                    aria-label={`Configure ${choice.space.name} on ${connectionName(choice.connection)}`}
                                    onPress={() => root.ui.openProjectSettings(keyOf(choice))}
                                >
                                    {m.desktop_settings_delegation_configure()}
                                </Button>
                            }
                        >
                            <Text variant="sm" color="secondary" truncate>
                                {connectionName(choice.connection)}
                            </Text>
                        </CardRow>
                    ))}
                </div>
            </SettingsLayout.Page>
        </>
    );
}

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
