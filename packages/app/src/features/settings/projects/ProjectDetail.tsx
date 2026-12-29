import { Button } from '@clowdy/components/Button';
import { CopyButton } from '@clowdy/components/CopyButton';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { ListBoxItem } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openConfirmModal, openFormDialog } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Spinner } from '@clowdy/components/Spinner';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Close } from '@clowdy/icons/12';
import { Plus } from '@clowdy/icons/14';
import { NO_PROJECT_ICON } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useRef, useState } from 'react';

import { OrganizationIcon } from '../../../shared/OrganizationIcon';
import { ProjectIcon } from '../../../shared/ProjectIcon';
import { useProjectIcon, useRootStore } from '../../../stores';
import { backends, SpaceSyncRow, spaceSyncStatus } from '../../backends';
import { SpaceTaskStorage, TaskStorageSettings } from '../../backends/SpaceTaskStorage';
import { spaceFolderConnection } from '../../spaceFolders/SpaceFolders';
import { useDraftField } from '../useDraftField';
import { deleteSpace } from './deleteSpace';
import styles from './ProjectDetail.module.css';
import { ProjectFolders } from './ProjectFolders';
import { isOnlyHere, removeProjectIcon, renameProject, restoreFolderIcon, uploadProjectIcon } from './projectActions';

import type { Project, ProjectInfo } from '@clowdy/protocol';
import type { RootStore } from '../../../stores';
import type { SharedSpace } from '../../backends/sharedSpaceDirectory';
import type { CreateOrganizationAndMoveResult, SpaceAdmin } from './useSpaceAdmin';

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
    // The name belongs to the account a Space is in, and to this computer only while it is in none. Without the right to change it, or before it is known who may, it is only shown.
    const onRename = admin
        ? (name: string) => admin.update({ name })
        : onlyHere
          ? (name: string) => renameProject(root, root.transport, project, name)
          : undefined;
    const isUnsynced = local && backends.available && !spaceSyncStatus(backends, project.id).isSyncedRemote;
    const canEditFolders =
        !root.cloudOnly ||
        (!project.personal && Boolean(spaceFolderConnection(root, root.spaceForUiProject(project.id))));

    return (
        <>
            {(!project.personal || choice || isUnsynced) && (
                <SettingsLayout.Section title="Space" action={choice && <SpaceId id={choice.space.id} />}>
                    {(!project.personal || isUnsynced) && (
                        <SettingsLayout.Card divided>
                            {!project.personal && (
                                <NameRow
                                    project={project}
                                    onRename={onRename}
                                    {...(local ? folderIcon(root, project) : accountIcon(choice, admin))}
                                />
                            )}
                            {choice && !project.personal && <OrganizationRow choice={choice} admin={admin} />}
                            {isUnsynced && (
                                <SpaceSyncRow
                                    projectId={project.id}
                                    projectName={project.name}
                                    onConnected={() => {
                                        const daemonId = root.daemonIdForTransport(root.transport);
                                        if (!daemonId) return;
                                        void root
                                            .refreshAttachedSpace(daemonId)
                                            .then(() => root.syncProjectFolders(root.transport, project.id))
                                            .catch(() => root.scheduleSharedRefresh());
                                    }}
                                />
                            )}
                            {!project.personal && <ShownHereRow project={project} />}
                        </SettingsLayout.Card>
                    )}
                </SettingsLayout.Section>
            )}

            {canEditFolders && (
                <ProjectFolders spaceKey={spaceKey} project={project} info={info} infoFailed={infoFailed} />
            )}

            {local ? (
                <SpaceTaskStorage projectId={project.id} />
            ) : (
                choice && (
                    <TaskStorageSettings key={spaceKey} connectionId={choice.connection.id} spaceId={choice.space.id} />
                )
            )}

            {!project.personal && (onlyHere || admin) && (
                <SettingsLayout.Section title={m.desktop_settings_copy_danger_zone()}>
                    <SettingsLayout.Card>
                        <DeleteRow project={project} admin={admin} info={info} />
                    </SettingsLayout.Card>
                </SettingsLayout.Section>
            )}
        </>
    );
});

/** The icon of a Space with folders on this computer can be the favicon of its main folder, so it is changed here, and from here in the account. */
function folderIcon(root: RootStore, project: Project): IconActions {
    const hasUpload = project.settings.icon != null && project.settings.icon !== NO_PROJECT_ICON;
    return {
        onUpload: file => uploadProjectIcon(root, root.transport, project, file),
        onReset: () =>
            hasUpload
                ? restoreFolderIcon(root, root.transport, project)
                : removeProjectIcon(root, root.transport, project),
    };
}

/** The icon of a Space that has no folders here is the picture its account has. */
const accountIcon = (choice?: SharedSpace, admin?: SpaceAdmin): IconActions => ({
    onUpload: admin?.uploadIcon,
    onReset: choice?.space.iconUpdatedAt != null ? admin?.resetIcon : undefined,
});

interface IconActions {
    onUpload?: (file: File) => Promise<boolean>;
    /** Absent while there is no picture to take away. */
    onReset?: () => Promise<boolean>;
}

interface NameRowProps extends IconActions {
    project: Project;
    /** Absent for someone who may not change the name: they see it, and the icon. */
    onRename?: (name: string) => Promise<boolean>;
}

/** Rename on blur or Enter; Escape puts the name back. The draft stays on screen until the saved name arrives. */
function NameRow({ project, onRename, onUpload, onReset }: NameRowProps) {
    const { fieldProps } = useDraftField(project.name, async draft => {
        const name = draft.trim();

        if (!name || name === project.name || !onRename) return true;

        // A refused name goes back to the saved one; an accepted one stays until the answer replaces the value.
        return !(await onRename(name));
    });

    return (
        <SettingsLayout.Row
            title={m.desktop_settings_copy_name()}
            description={m.desktop_settings_extra_how_the_space_is_listed_in_clowdy()}
            controlWidth={onRename ? true : undefined}
        >
            {onRename && onUpload ? (
                <Input
                    {...fieldProps}
                    type="text"
                    aria-label={m.web_space_name()}
                    maxLength={200}
                    size="sm"
                    variant="bordered"
                    className={styles.nameField}
                >
                    <IconField slot="prefix" project={project} onUpload={onUpload} onReset={onReset} />
                </Input>
            ) : (
                <span className={styles.sharedName}>
                    <ProjectIcon project={project} size={20} />
                    <Text variant="sm" truncate>
                        {project.name}
                    </Text>
                </span>
            )}
        </SettingsLayout.Row>
    );
}

/** The organization the Space is in. Its administrator can move the Space to another one, everyone else only sees it. */
const OrganizationRow = observer(function OrganizationRow({
    choice: { space },
    admin,
}: {
    choice: SharedSpace;
    admin?: SpaceAdmin;
}) {
    const root = useRootStore();

    if (!admin) {
        const organization = root.organizations.find(org => org.id === space.teamId);
        return (
            organization && (
                <SettingsLayout.Row
                    title={m.desktop_connections_team()}
                    description={m.desktop_space_in_organization_description()}
                >
                    <span className={styles.sharedName}>
                        <OrganizationIcon organization={organization} />
                        <Text variant="sm" truncate>
                            {organization.name}
                        </Text>
                    </span>
                </SettingsLayout.Row>
            )
        );
    }

    const currentOrg = admin.organizations.find(org => org.id === space.teamId);
    const canChange = admin.canCreateOrganization || admin.organizations.length > 1;

    const openCreateAndMove = () => {
        openFormDialog({
            width: 440,
            component: (
                <CreateOrganizationAndMoveDialog
                    spaceName={space.name}
                    onSubmit={(name, existingOrganizationId) =>
                        admin.createOrganizationAndMove(name, existingOrganizationId)
                    }
                />
            ),
        });
    };

    return (
        <SettingsLayout.Row
            title={m.desktop_connections_team()}
            description={
                currentOrg?.personal
                    ? m.desktop_space_personal_organization_description()
                    : m.desktop_space_organization_description()
            }
            controlWidth={canChange || undefined}
        >
            {canChange ? (
                <Select
                    aria-label={m.desktop_connections_team()}
                    size="sm"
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
                    action={
                        admin.canCreateOrganization
                            ? {
                                  text: m.desktop_space_create_organization(),
                                  icon: <Plus />,
                                  onAction: openCreateAndMove,
                              }
                            : undefined
                    }
                >
                    {org => <ListBoxItem id={org.id} text={org.name} icon={<OrganizationIcon organization={org} />} />}
                </Select>
            ) : (
                <Text variant="sm" color="secondary" truncate>
                    {currentOrg?.name}
                </Text>
            )}
        </SettingsLayout.Row>
    );
});

function CreateOrganizationAndMoveDialog({
    spaceName,
    onSubmit,
}: {
    spaceName: string;
    onSubmit: (name: string, existingOrganizationId?: string) => Promise<CreateOrganizationAndMoveResult>;
}) {
    const { modal } = useModalContext();
    const [name, setName] = useState('');
    const [createdOrganizationId, setCreatedOrganizationId] = useState<string>();
    const [pending, setPending] = useState(false);

    const submit = async () => {
        if ((!name.trim() && !createdOrganizationId) || pending) return;
        setPending(true);
        const result = await onSubmit(name, createdOrganizationId);
        if (result.ok) modal.cancel();
        else {
            if (result.createdOrganizationId) setCreatedOrganizationId(result.createdOrganizationId);
            setPending(false);
        }
    };

    return (
        <DialogLayout
            title={m.desktop_space_create_organization_and_move_title({ name: spaceName })}
            onSubmit={() => void submit()}
            actions={
                <Button
                    type="submit"
                    color="contrast"
                    isDisabled={!name.trim() && !createdOrganizationId}
                    isPending={pending}
                >
                    {m.desktop_space_create_organization_and_move()}
                </Button>
            }
        >
            <FormField layout="vertical">
                <FormField.Label>{m.web_organization_name()}</FormField.Label>
                <Input
                    type="text"
                    aria-label={m.web_organization_name()}
                    placeholder={m.web_organization_name()}
                    value={name}
                    onChange={setName}
                    maxLength={200}
                    isDisabled={pending || createdOrganizationId !== undefined}
                    autoFocus
                />
            </FormField>
            {name.trim() && (
                <Text color="secondary">{m.desktop_space_move_message({ organization: name.trim() })}</Text>
            )}
        </DialogLayout>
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

/** Deletes the Space from its account, or, for one that is only on this device, from here. */
function DeleteRow({ project, admin, info }: { project: Project; admin?: SpaceAdmin; info: ProjectInfo | undefined }) {
    const root = useRootStore();
    const [isPending, setPending] = useState(false);
    const isWorking = !admin && (info?.activeRuns ?? 0) > 0;

    return (
        <SettingsLayout.Row
            title={m.desktop_space_delete()}
            description={admin ? m.desktop_space_delete_description() : m.desktop_space_delete_local_description()}
        >
            <Button
                color="danger"
                size="sm"
                isDisabled={isWorking || admin?.pending}
                isPending={isPending}
                disabledReason={isWorking ? m.desktop_space_agents_working() : undefined}
                onPress={() => {
                    setPending(true);
                    void deleteSpace(root, root.transport, project, { admin, info }).finally(() => setPending(false));
                }}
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
}: { project: Project; slot?: string } & IconActions & Required<Pick<IconActions, 'onUpload'>>) {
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
                {uploading ? <Spinner size="xs" /> : <ProjectIcon project={project} size={16} />}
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
