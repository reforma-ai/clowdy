import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { SortableList } from '@clowdy/components/SortableList';
import { formatList } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { Plus } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect } from 'react';

import { openAddProject } from '../../../shell/projectDialogs';
import { slotOfProject } from '../../../shell/projectSwitch';
import { useRootStore } from '../../../stores';
import { connectionName } from '../../backends/backendsView';
import { keyOf, type SharedSpace } from '../../backends/sharedSpaceDirectory';
import { useOrganizationDirectory } from '../organization/useDirectory';
import { deleteSpace } from './deleteSpace';
import { ProjectDetail } from './ProjectDetail';
import { ProjectRow } from './ProjectRow';
import styles from './ProjectsPage.module.css';
import { isOnlyHere, openProject, reorderSpaces } from './projectActions';
import { useProjectsInfo } from './useProjectsInfo';
import { useSpaceAdmin } from './useSpaceAdmin';

import type { Project, ProjectInfo } from '@clowdy/protocol';
import type { RootStore } from '../../../stores';

/**
 * Settings > Spaces: every Space of the user in their own order, which they drag, under the organization each is in when the user has several, and the page of the one that is open
 * over it. It shows all of them whatever organization the window is on.
 */
export const ProjectsPage = observer(function ProjectsPage() {
    const root = useRootStore();
    const { info, failed } = useProjectsInfo();
    const { data: freshDirectory, reload } = useOrganizationDirectory(root.webAuth);
    // The account is read each time the page opens. Until it is, the page shows what the window knew already, so no row of it comes in late and moves the others.
    const directory =
        freshDirectory ??
        (root.webAuth && root.lastAccountRead(root.webAuth.session.backendId, root.webAuth.session.userId));

    const cloudConnection = root.webAuth
        ? root.backends?.connectionOfBackend(root.webAuth.session.backendId)
        : undefined;

    useEffect(() => {
        const targetSpaceId = root.ui.settingsOrganizationSpaceId;
        if (!targetSpaceId) return;
        const match =
            root.allSharedSpaces.find(choice => choice.space.id === targetSpaceId) ??
            (directory && cloudConnection
                ? (() => {
                      const s = directory.spaces.find(candidate => candidate.id === targetSpaceId);
                      return s ? { connection: cloudConnection, space: s } : undefined;
                  })()
                : undefined);
        if (match) {
            root.ui.setSettingsOrganizationSpace(null);
            root.ui.openProjectSettings(keyOf(match), match.space.name);
        }
    }, [root.ui, root.ui.settingsOrganizationSpaceId, root.allSharedSpaces, directory, cloudConnection]);

    const openId = root.ui.settingsProjectId;
    const cloudChoices = [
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
    const local = [...root.projects, ...root.directSshProjects].find(project => project.id === (localId ?? openId));
    const link = local && root.backends?.linkOf(local.id);
    const choice =
        opened ??
        (link &&
            cloudChoices.find(
                ({ connection, space }) => connection.backendId === link.backendId && space.id === link.spaceId
            ));
    const selected = local ?? (opened && root.sharedProject(opened)) ?? (openId ? root.projectById(openId) : undefined);
    // The account was read when the page opened, so a Space connected since then is not in it: without another read its page has no rights to go by, and no Delete Space.
    const unreadSpaceId =
        !choice && freshDirectory && link?.backendId === root.webAuth?.session.backendId ? link?.spaceId : undefined;

    useEffect(() => {
        if (unreadSpaceId) reload();
    }, [unreadSpaceId, reload]);

    const admin = useSpaceAdmin(choice, directory, reload);
    const spaceKey = choice ? keyOf(choice) : selected?.id;
    // The page itself goes by the id it was opened with, as the title's path does: `spaceKey` changes when the account is read or the Space is connected, and a page with a new key
    // slides in again over itself.
    const pageKey = selected && openId ? openId : undefined;

    const remotes = (root.backends?.connected ?? []).filter(connection => !connection.ssh);
    const isGrouped = root.organizations.length > 1;
    // With several accounts connected, a Space says which one it is in, unless the heading of its organization does.
    const isAccountNoted = (choice: SharedSpace) =>
        remotes.length > 1 && !(isGrouped && root.organizationOf(keyOf(choice)));
    const sharedNote = (choice: SharedSpace) =>
        [isAccountNoted(choice) && connectionName(choice.connection), whereNotHere(root, keyOf(choice))]
            .filter(Boolean)
            .join(', ');
    // Read here and not in a row's render: the list draws the rows, and it does not follow the stores.
    const shared = new Map(root.allSharedSpaces.map(choice => [root.sharedProject(choice), sharedNote(choice)]));
    const spaces = root.inSpaceOrder([...root.projects, ...root.directSshProjects, ...shared.keys()]);
    const row = (project: Project) => (
        <SpaceRow key={project.id} project={project} info={info.get(project.id)} sharedNote={shared.get(project)} />
    );
    const list = (label: string, shown: readonly Project[]) => (
        <div className={styles.list}>
            {shown.filter(project => project.personal).map(row)}
            <SortableList
                aria-label={label}
                items={shown.filter(project => !project.personal)}
                getKey={project => project.id}
                getTextValue={project => project.name}
                getDragHandleOptions={() => ({ variant: 'surface', edgeOffset: '10' })}
                onChange={moved => void reorderSpaces(root, withMoved(spaces, moved))}
            >
                {row}
            </SortableList>
        </div>
    );
    const groups = isGrouped ? spaceGroups(root, spaces, remotes.length > 1) : undefined;

    return (
        <>
            <SettingsLayout.Pane paneKey={pageKey}>
                {selected && spaceKey && (
                    <>
                        {selected.personal && (
                            <SettingsLayout.Intro>{m.desktop_settings_project_personal_note()}</SettingsLayout.Intro>
                        )}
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
                {spaces.length === 0 ? (
                    <SettingsLayout.EmptyCard
                        label={m.desktop_settings_extra_no_spaces_yet()}
                        action={<AddProjectButton />}
                    />
                ) : groups ? (
                    groups.map(({ id, name, account, spaces: shown }) => (
                        <SettingsLayout.Section key={id} title={name} description={account}>
                            {shown.length > 0 ? (
                                list(account ? `${name}, ${account}` : name, shown)
                            ) : (
                                <SettingsLayout.EmptyCard label={m.web_this_organization_has_no_spaces_yet()} />
                            )}
                        </SettingsLayout.Section>
                    ))
                ) : (
                    list(m.desktop_conversation_spaces(), spaces)
                )}
            </SettingsLayout.Page>
        </>
    );
});

interface SpaceGroup {
    id: string;
    name: string;
    /** The account the organization is in, when several are connected: two of them can have organizations of one name. */
    account?: string;
    spaces: Project[];
}

/** The Spaces under the organization each is in, and those that are in none of them last. */
function spaceGroups(root: RootStore, spaces: readonly Project[], withAccount: boolean): SpaceGroup[] {
    const spacesOf = (id: string | undefined) => spaces.filter(project => root.organizationOf(project.id)?.id === id);
    const others = spacesOf(undefined);
    const accountOf = (id: string) => {
        const connection = withAccount ? root.connectionOfOrganization(id) : undefined;
        return connection && connectionName(connection);
    };

    return [
        ...root.organizations.map(({ id, name }) => ({ id, name, account: accountOf(id), spaces: spacesOf(id) })),
        ...(others.length > 0 ? [{ id: 'other', name: m.desktop_space_other_group(), spaces: others }] : []),
    ];
}

/** The order of all Spaces after those of one group changed places: the group keeps the places it had among the others. */
function withMoved(spaces: readonly Project[], moved: readonly Project[]): Project[] {
    const ids = new Set(moved.map(project => project.id));
    const next = moved.values();

    return spaces
        .filter(project => !project.personal)
        .map(project => (ids.has(project.id) ? (next.next().value ?? project) : project));
}

/** For a Space this computer has no folders of: the connected devices that have them, or that they are not here, which the web version has no computer to say of. */
function whereNotHere(root: RootStore, spaceKey: string): string | false {
    const devices = root.projectBindings(spaceKey).filter(({ project }) => project.folders.length > 0);
    if (devices.length > 0)
        return m.desktop_space_folders_on({
            devices: formatList(
                devices.map(({ daemonId }) => root.daemonLabel(daemonId)),
                { type: 'conjunction' }
            ),
        });
    return !root.cloudOnly && m.desktop_space_not_here();
}

interface SpaceRowProps {
    project: Project;
    info: ProjectInfo | undefined;
    /** Where the Space is, for one that is only in the account. */
    sharedNote: string | undefined;
}

const SpaceRow = observer(function SpaceRow({ project, info, sharedNote }: SpaceRowProps) {
    const root = useRootStore();
    const isShared = sharedNote !== undefined;
    const isHidden = root.isSpaceHidden(project);

    return (
        <ProjectRow
            project={project}
            info={info}
            note={sharedNote}
            isNotHere={isShared && !root.cloudOnly}
            isHidden={isHidden}
            onToggleHidden={project.personal ? undefined : () => root.setSpaceHidden(project, !isHidden)}
            slot={slotOfProject(root.shownProjects, project)}
            onManage={() => root.ui.openProjectSettings(project.id, isShared ? project.name : undefined)}
            onOpen={() => openProject(root, project)}
            onRemove={
                !isShared && !project.personal && isOnlyHere(root, project)
                    ? () => deleteSpace(root, root.transport, project, { info })
                    : undefined
            }
        />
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
