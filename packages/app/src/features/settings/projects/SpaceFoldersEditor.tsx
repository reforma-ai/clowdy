import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { Badge } from '@clowdy/components/Tag';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { Edit } from '@clowdy/icons/12';
import { ArrowUpRight, Laptop, Server } from '@clowdy/icons/14';
import { Github } from '@clowdy/icons/logo';
import { folderNames } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { PlaceTransportProvider } from '../../../daemon/usePlaceTransport';
import { displayError } from '../../../shared/i18nDaemon';
import { CloneProgress } from '../../../shell/CloneProgress';
import { FolderList } from '../../../shell/FolderList';
import { isRemoteDaemon } from '../../remote/useRemoteMode';
import { SpaceFolderSetup } from '../../spaceFolders/SpaceFolderSetup';
import {
    FolderCandidates,
    FolderSetupActions,
    FolderSetupDetails,
    spaceFolderSetupConnection,
    spaceFolderSetupScope,
    useFolderSetup,
} from '../../spaceFolders/SpaceFolders';
import { type FolderClone, spaceClones } from '../../spaceFolders/spaceClones';
import { openFolderSettings } from './FolderWorkspaceDialog';
import styles from './ProjectDetail.module.css';
import { addFolders, locateFolderByDialog, removeFolder, reorderSpaceFolders } from './projectActions';
import { type FolderView, folderViews, missingFolderNote, type RemoteLink, siteName } from './projectView';
import { mergeSpaceFolderRows } from './spaceFolderRows';
import { useProjectsInfo } from './useProjectsInfo';

import type { BackendScope, Project, ProjectFolder, ProjectInfo } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { Transport } from '../../../daemon/transport';
import type { CloneJob } from '../../../shell/cloneJob';
import type { RootStore } from '../../../stores';

export interface SpaceFoldersEditorProps {
    root: RootStore;
    project: Project;
    info?: ProjectInfo;
    initialDaemonId?: string;
    preparation?: { folderId?: string; folderName?: string; message: string; retry?: () => void };
}

export const SpaceFoldersEditor = observer(function SpaceFoldersEditor({
    root,
    project: initial,
    info,
    isOpen,
    frame = (device, content) => (
        <Box gap="md">
            {device}
            {content}
        </Box>
    ),
    initialDaemonId,
    preparation,
}: SpaceFoldersEditorProps & {
    isOpen?: () => boolean;
    /** Puts the choice of device, there only when the user has several, in the heading of the place that shows the folders. */
    frame?: (device: ReactNode, content: ReactNode) => ReactNode;
}) {
    const [scope] = useState(() => spaceFolderSetupScope(root, initial.id));
    const [followsSelection] = useState(() => scope && root.selectedProjectId === initial.id);
    // Of a Space that is only in the account there is no project to edit here, whether or not the account can be reached now.
    const [backendOnly] = useState(
        () =>
            !root.projects.some(project => project.id === initial.id) &&
            Boolean(scope || root.spaceForUiProject(initial.id) || root.projectState(initial.id)?.backendOnly)
    );
    const [daemonId, setDaemonId] = useState(initialDaemonId ?? root.daemons.primaryId);
    const [opening, setOpening] = useState(false);
    const [connectionError, setConnectionError] = useState('');
    const [retry, setRetry] = useState(0);
    const selectedSpace = root.selectedProjectId && root.spaceForUiProject(root.selectedProjectId);
    const inScope =
        !followsSelection ||
        (selectedSpace && selectedSpace.backendId === scope?.backendId && selectedSpace.spaceId === scope.spaceId);
    const connection = scope && inScope ? spaceFolderSetupConnection(root, scope, scope.account) : undefined;
    const local = daemonId === root.daemons.primaryId;
    const machines = scope
        ? root
              .availableCreateMachines({ ownerOnly: true, preferredDaemonId: daemonId })
              .filter(machine => machine.isLocal || machine.backendId === scope.backendId)
        : [];
    const machine = machines.find(candidate => candidate.daemonId === daemonId);
    const peer = !local && root.enrolled.get(daemonId);
    const connected = peer && peer.phase === 'ready' && root.daemons.entryOf(daemonId)?.status === 'connected';
    const transport = local ? root.transport : connected ? peer.gatedTransport : undefined;
    const project =
        (scope && connection && root.spaceFolderDeviceProject(scope, daemonId)) ??
        (local && !backendOnly ? (root.projectById(initial.id) ?? initial) : undefined);
    const connectionId = machine?.connectionId;
    const machineId = machine?.machineId;
    useEffect(() => {
        if (local || !connection || !connectionId || !machineId || connected) return;
        let active = true;
        setOpening(true);
        setConnectionError('');
        void root
            .openEnrolledDaemon({ connectionId, machineId, backendId: connection.backendId ?? undefined })
            .then(
                result => {
                    if (active && result.phase === 'unreachable') {
                        setConnectionError(result.loadError || m.desktop_settings_space_remote_unavailable());
                    }
                },
                error => {
                    if (active) setConnectionError(displayError(error));
                }
            )
            .finally(() => {
                if (active) setOpening(false);
            });
        return () => {
            active = false;
        };
    }, [root, local, connection, connectionId, machineId, connected, retry]);

    const { info: loaded } = useProjectsInfo({
        enabled: Boolean(project && (!info || project.id !== initial.id)),
        refreshProjectId: project?.id,
        reloadKey: JSON.stringify(project?.folders),
    });
    const targetName =
        machine?.name ?? root.daemonLabel(scope ? daemonId : root.resolveDaemonId({ projectId: initial.id }));
    const deviceOptions = machines.map(item => ({ id: item.daemonId, name: item.name }));
    if (!machine && scope) deviceOptions.push({ id: daemonId, name: targetName });
    const targetInfo = project && ((project.id === initial.id ? info : undefined) ?? loaded.get(project.id));
    const error = daemonId === initialDaemonId ? preparation : undefined;

    const device = deviceOptions.length > 1 && (
        <Select
            aria-label={m.desktop_settings_target_device()}
            className={styles.folderDevice}
            popoverClassName={styles.folderDevicePopover}
            size="sm"
            variant="filling"
            placement="bottom end"
            icon={local ? <Laptop aria-hidden="true" /> : <Server aria-hidden="true" />}
            items={deviceOptions}
            selectedKey={daemonId}
            onSelectionChange={(key: unknown) => {
                if (!key) return;
                setOpening(false);
                setConnectionError('');
                setDaemonId(String(key));
            }}
        >
            {item => (
                <ListBoxItem id={item.id} textValue={item.name}>
                    <Text slot="label" whitespace="normal" wrap="anywhere">
                        {item.name}
                    </Text>
                </ListBoxItem>
            )}
        </Select>
    );

    return frame(
        device,
        <>
            {(scope && !local && (!connection || !transport)) || (backendOnly && !connection) ? (
                <Box gap="sm">
                    <Text role={opening ? 'status' : 'alert'}>
                        {opening
                            ? m.desktop_preparing_space_on_name({ name: targetName })
                            : connectionError || m.desktop_settings_space_remote_unavailable()}
                    </Text>
                    {connection && machine && !opening && (
                        <Button size="sm" onPress={() => setRetry(value => value + 1)}>
                            {m.common_retry()}
                        </Button>
                    )}
                </Box>
            ) : (
                <FolderEditorSession
                    key={JSON.stringify([scope?.account, scope?.spaceId, daemonId, Boolean(connection)])}
                    root={root}
                    project={project}
                    info={targetInfo}
                    transport={scope ? (transport ?? root.transport) : root.transportFor({ projectId: initial.id })}
                    canEditProject={local || !scope}
                    preparation={error}
                    isOpen={isOpen}
                    create={() =>
                        scope && connection && transport
                            ? new SpaceFolderSetup(
                                  root,
                                  connection,
                                  scope.backendId,
                                  scope.spaceId,
                                  initial.name,
                                  isOpen,
                                  daemonId,
                                  transport
                              )
                            : undefined
                    }
                />
            )}
        </>
    );
});

const FolderEditorSession = observer(function FolderEditorSession({
    root,
    project,
    info,
    transport,
    canEditProject,
    preparation,
    isOpen,
    create,
}: {
    root: RootStore;
    project?: Project;
    info?: ProjectInfo;
    transport: Transport;
    canEditProject: boolean;
    preparation?: SpaceFoldersEditorProps['preparation'];
    isOpen?: () => boolean;
    create: () => SpaceFolderSetup | undefined;
}) {
    const [setup] = useState(create);
    useFolderSetup(setup);
    const active = useRef(true);
    const queued = useRef(Promise.resolve());
    const [pending, setPending] = useState(false);
    const [clones, setClones] = useState<CloneJob[]>([]);
    const waiting = useRef(new Set<CloneJob>());
    const [order, setOrder] = useState<{ base: readonly ProjectFolder[]; folders: ProjectFolder[] }>();
    const folders = (order && order.base === project?.folders ? order.folders : project?.folders) ?? [];

    // Where the folders are is not known on a computer the account does not have yet, so they would only repeat the ones of the project.
    const spaceRows = setup && !(setup.unpaired && project) ? setup.rows : [];
    const jobByPath = new Map(clones.map(job => [job.path, job]));
    const views = folderViews({ folders }, info);
    const rows = mergeSpaceFolderRows(views, spaceRows).map(({ view, setup: row }) => {
        const path = view?.folder.path ?? '';
        const url = view?.setup?.cloneUrl;
        const clone: FolderClone | undefined =
            project && row && view && url
                ? { transport, projectId: project.id, folderId: view.folder.id, name: row.folder.name, url, path }
                : undefined;
        return { path, view, row, clone, job: jobByPath.get(path) };
    });
    for (const job of clones) {
        if (!rows.some(row => row.path === job.path))
            rows.push({ path: job.path, job, view: undefined, row: undefined, clone: undefined });
    }
    const names = folderNames(rows.map(entry => entry.view?.folder ?? { path: entry.path }));
    const entries = rows.map((entry, index) => ({
        ...entry,
        name: entry.view?.name ?? entry.row?.folder.name ?? names[index] ?? entry.path,
    }));

    useEffect(() => {
        active.current = true;
        return () => {
            active.current = false;
        };
    }, []);

    // A clone can finish while a confirmation is open, or while another clone is joining the space.
    function change(action: () => Promise<boolean | void>): Promise<boolean> {
        const done = queued.current.then(async () => {
            if (active.current) setPending(true);
            try {
                return (await action()) !== false;
            } catch (error) {
                toast.error({ message: displayError(error) });
                return false;
            } finally {
                if (active.current) setPending(false);
            }
        });
        queued.current = done.then(() => undefined);
        return done;
    }

    // The first folder of a Space that has none here also makes the Space's project on this device.
    const join = async (paths: string[]) => {
        if (project) {
            await addFolders(root, project, paths);
            await setup?.load();
        } else for (const path of paths) await setup?.add(path);
    };

    const add = (paths: string[]) => {
        if (paths.length && active.current && (isOpen?.() ?? true)) void change(() => join(paths));
    };

    const startClone = (job: CloneJob) => {
        waiting.current.add(job);
        setClones(current => [...current, job]);
        void job.result.then(async path => {
            if (!waiting.current.delete(job)) return;
            if (path !== undefined) await change(() => join([path]));
            if (active.current) setClones(current => current.filter(candidate => candidate !== job));
        });
    };

    const namedPreparationRows = preparation?.folderName
        ? setup?.rows.filter(row => row.folder.name === preparation.folderName)
        : undefined;
    const preparationRow =
        preparation &&
        (setup?.rows.find(row => row.folder.id === preparation.folderId) ??
            (namedPreparationRows?.length === 1 ? namedPreparationRows[0] : undefined));
    const edit = canEditProject && project;
    // On another device folders join a Space through the rows it already has.
    // The first folder of a Space goes into its shared list, which only an administrator of the organization changes.
    const memberOnly = Boolean(setup && !project && isMemberOnly(root, setup));
    const canAdd =
        Boolean(edit) || (!project && canEditProject && setup?.status === 'ready' && !setup.unpaired && !memberOnly);
    // One that something else on the device clones is not for this window to start or to wait for.
    const isRunning = ({ projectId, folderId }: FolderClone) => spaceClones.isRunning(projectId, folderId);
    const toClone = entries.flatMap(({ clone, view }) =>
        clone && !view?.setup?.hasFiles && (!view?.setup?.cloning || isRunning(clone)) ? [clone] : []
    );
    const isCloning = toClone.some(isRunning);
    const isGitMissing = root.githubFor(transport).setup?.git?.installed === false;
    return (
        <PlaceTransportProvider value={transport}>
            <FolderList
                revealActionsOnHover
                isBusy={pending || setup?.busy}
                items={entries}
                getKey={entry => entry.row?.folder.id ?? entry.view?.folder.id ?? entry.path}
                getSpaceFolderId={entry => entry.row?.folder.id}
                isMain={entry => entry.view?.isMain ?? false}
                getPath={entry => entry.path}
                renderNameAction={({ view, name }) =>
                    view &&
                    edit &&
                    !edit.personal && <RenameFolderButton root={root} project={edit} view={view} name={name} />
                }
                renderMark={({ row, view }) =>
                    row?.origin === 'found' &&
                    !view?.setup && (
                        <Badge size="xs" textValue={m.desktop_space_folders_found()}>
                            {m.desktop_space_folders_found()}
                        </Badge>
                    )
                }
                getName={entry => entry.name}
                renderDetails={({ view, row, clone, job }) => (
                    <>
                        {view && project && <FolderState project={project} view={view} />}
                        {view?.setup && !view.setup.cloning && !row && setup?.status === 'loading' && (
                            <Text role="status" variant="sm" color="warning">
                                {m.desktop_space_folders_looking()}
                            </Text>
                        )}
                        {row && setup && (
                            <FolderSetupDetails
                                row={row}
                                setup={setup}
                                view={view}
                                clone={clone}
                                preparationError={
                                    row === preparationRow && !setup.error ? preparation?.message : undefined
                                }
                            />
                        )}
                        {row && setup && <FolderCandidates row={row} setup={setup} view={view} />}
                        {job && <CloneProgress job={job} />}
                    </>
                )}
                renderActions={({ view, row, clone }) => (
                    <>
                        {row && setup ? (
                            <FolderSetupActions
                                row={row}
                                setup={setup}
                                view={view}
                                clone={clone}
                                isDisabled={pending || (view?.isMain && (info?.activeRuns ?? 0) > 0)}
                            />
                        ) : (
                            view &&
                            edit &&
                            setup?.status !== 'loading' && (
                                <LocateButton
                                    view={view}
                                    transport={transport}
                                    onLocate={() => void change(() => locateFolderByDialog(root, edit, view.folder))}
                                    isDisabled={view.isMain && (info?.activeRuns ?? 0) > 0}
                                />
                            )
                        )}
                        {view?.remote && <RemoteButton remote={view.remote} />}
                    </>
                )}
                canRemove={({ job, view, clone }) =>
                    Boolean(
                        job ||
                            (view &&
                                folders.length > 1 &&
                                !(clone && spaceClones.isRunning(clone.projectId, clone.folderId)))
                    )
                }
                onRemove={
                    edit
                        ? async ({ job, view }) => {
                              if (job) {
                                  if (!waiting.current.delete(job)) return false;
                                  job.cancel();
                                  setClones(current => current.filter(candidate => candidate !== job));
                                  return !view;
                              }
                              if (!view) return false;
                              return change(() => removeFolder(root, edit, view.folder, !view.missing));
                          }
                        : undefined
                }
                onReorder={
                    edit
                        ? next => {
                              const reordered = next.flatMap(entry => entry.view?.folder ?? []);
                              const base = edit.folders;
                              setOrder({ base, folders: reordered });
                              void change(() => reorderSpaceFolders(root, edit, reordered)).then(() =>
                                  setOrder(undefined)
                              );
                          }
                        : undefined
                }
                canDrop={({ items, target }) => Boolean(target?.view && items.every(item => item.view))}
                onAdd={canAdd ? add : undefined}
                onClone={startClone}
                transport={transport}
                empty={
                    setup?.status === 'loading'
                        ? m.desktop_space_folders_loading()
                        : setup?.status === 'ready'
                          ? memberOnly
                              ? m.desktop_space_folders_empty_member()
                              : m.desktop_space_folders_empty()
                          : undefined
                }
            />
            {setup?.error ? (
                <FolderNotice text={setup.error} isError>
                    <Button size="sm" variant="bordered" isDisabled={setup.busy} onPress={() => void setup.load()}>
                        {m.common_retry()}
                    </Button>
                </FolderNotice>
            ) : setup?.unpaired ? (
                <FolderNotice text={m.desktop_space_folders_unpaired()}>
                    <Button size="sm" variant="bordered" isPending={setup.pairing} onPress={() => void setup.pair()}>
                        {m.desktop_space_folders_pair()}
                    </Button>
                </FolderNotice>
            ) : (
                preparation?.retry && (
                    <FolderNotice text={preparationRow ? undefined : preparation.message}>
                        <Button size="sm" variant="bordered" onPress={preparation.retry} isDisabled={setup?.busy}>
                            {m.common_retry()}
                        </Button>
                    </FolderNotice>
                )
            )}
            {toClone.length > 0 && (
                <Box direction="row" justify="end">
                    <Button
                        color="contrast"
                        isPending={isCloning}
                        isDisabled={pending || setup?.busy || isGitMissing}
                        onPress={() => {
                            setup?.forgetFailures();
                            void spaceClones.cloneAll(toClone);
                        }}
                    >
                        {m.desktop_space_folders_clone_all()}
                    </Button>
                </Box>
            )}
        </PlaceTransportProvider>
    );
});

/** The user belongs to the organization of the Space without administering it. An unknown role counts as an administrator: the server has the last word. */
/** Whether the user can only read the folders of the Space. */
export function isMemberOnly(root: RootStore, { backendId, spaceId }: BackendScope): boolean {
    const teamId = root.allSharedSpaces.find(
        ({ connection, space }) => connection.backendId === backendId && space.id === spaceId
    )?.space.teamId;
    const role = root.organizations.find(organization => organization.id === teamId)?.role;
    return role !== undefined && role !== 'admin';
}

/** A line under the list about all of its folders, with what the user can do about it. */
function FolderNotice({ text, isError, children }: { text?: string; isError?: boolean; children: ReactNode }) {
    return (
        <Box direction="row" align="center" justify={text ? 'between' : 'end'} gap="sm" wrap>
            {text && (
                <Text
                    role={isError ? 'alert' : 'status'}
                    variant="sm"
                    color={isError ? 'danger' : 'secondary'}
                    wrap="anywhere"
                >
                    {text}
                </Text>
            )}
            {children}
        </Box>
    );
}

/** Under a folder's path: that it is missing, or else a git remote that has no page to open. */
function FolderState({ project, view }: { project: Project; view: FolderView }) {
    if (view.missing)
        return (
            <Text variant="sm" color="warning">
                {missingFolderNote(project, view.isMain)}
            </Text>
        );

    return view.remote && !view.remote.href ? (
        <Text variant="sm" color="secondary" className={styles.value}>
            {view.remote.text}
        </Text>
    ) : null;
}

/**
 * For a folder that is gone from the disk: asks where it is now and moves the folder there, so its chats stay with it (`locateFolderByDialog`). Nothing for a folder that is
 * there, or in a window with no folder dialog. The main folder waits while agents work, as the page says under the list.
 */
function LocateButton({
    view,
    transport,
    isDisabled,
    onLocate,
}: {
    view: FolderView;
    transport: Transport;
    isDisabled: boolean;
    onLocate: () => void;
}) {
    // The dialog picks a folder of this computer, not of the server the project's folders are on.
    if (isRemoteDaemon(transport) || !window.desktop?.chooseDirectories) return null;

    return (
        <Tooltip content={m.desktop_settings_project_folder_pick()}>
            <Button
                variant="filling"
                color="secondary"
                size="sm"
                aria-label={m.desktop_settings_project_locate_folder({ name: view.name })}
                data-folder-locate={!view.missing || undefined}
                isDisabled={isDisabled}
                onPress={onLocate}
            >
                {m.desktop_connections_locate()}
            </Button>
        </Tooltip>
    );
}

function RenameFolderButton({
    root,
    project,
    view,
    name,
}: {
    root: RootStore;
    project: Project;
    view: FolderView;
    name: string;
}) {
    return (
        <Tooltip content={m.desktop_settings_project_folder_rename()}>
            <Button
                variant="transparent"
                color="secondary"
                size="xs"
                iconOnly
                data-folder-rename
                aria-label={m.desktop_settings_project_rename_named_folder({ name })}
                onPress={() =>
                    openFolderSettings({
                        root,
                        projectId: project.id,
                        folderId: view.folder.id,
                        name,
                        section: 'name',
                    })
                }
            >
                <Edit />
            </Button>
        </Tooltip>
    );
}

/** The `origin` remote's page, when it names a repository on a web host: Open in GitHub, with the repository on hover. */
function RemoteButton({ remote }: { remote: RemoteLink }) {
    if (!remote.href) return null;

    const site = siteName(remote.href);

    return (
        <Tooltip content={remote.text}>
            <Button
                variant="filling"
                color="secondary"
                size="sm"
                href={remote.href}
                target="_blank"
                rel="noreferrer"
                data-folder-remote
            >
                {site === 'GitHub' ? <Github size={14} /> : <ArrowUpRight />}
                {`Open in ${site}`}
            </Button>
        </Tooltip>
    );
}
