import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { ArrowUpRight, Edit, Laptop, Server } from '@clowdy/icons/14';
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
    folderPathNote,
    folderSetupPath,
    spaceFolderSetupConnection,
    spaceFolderSetupScope,
    useFolderSetup,
} from '../../spaceFolders/SpaceFolders';
import { openFolderSettings } from './FolderWorkspaceDialog';
import styles from './ProjectDetail.module.css';
import { addFolders, locateFolderByDialog, removeFolder, reorderSpaceFolders } from './projectActions';
import { type FolderView, folderViews, missingFolderNote, type RemoteLink, siteName } from './projectView';
import { mergeSpaceFolderRows } from './spaceFolderRows';
import { useProjectsInfo } from './useProjectsInfo';

import type { Project, ProjectFolder, ProjectInfo } from '@clowdy/protocol';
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
    onComplete,
    onBusyChange,
    action,
    initialDaemonId,
    preparation,
}: SpaceFoldersEditorProps & {
    isOpen?: () => boolean;
    /** Puts the choice of device, there only when the user has several, in the heading of the place that shows the folders. */
    frame?: (device: ReactNode, content: ReactNode) => ReactNode;
    /** Every folder of the Space is connected on the device. */
    onComplete?: () => void;
    /** A folder is being connected or cloned, which leaving the editor would cancel. */
    onBusyChange?: (isBusy: boolean) => void;
    /** Goes under the folders, beside Connect all. `isBusy` as in `onBusyChange`. */
    action?: (isBusy: boolean) => ReactNode;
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
                    deviceName={targetName}
                    onComplete={onComplete}
                    onBusyChange={onBusyChange}
                    action={action}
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
    deviceName,
    onComplete,
    onBusyChange,
    action,
    create,
}: {
    root: RootStore;
    project?: Project;
    info?: ProjectInfo;
    transport: Transport;
    canEditProject: boolean;
    preparation?: SpaceFoldersEditorProps['preparation'];
    isOpen?: () => boolean;
    deviceName: string;
    onComplete?: () => void;
    onBusyChange?: (isBusy: boolean) => void;
    action?: (isBusy: boolean) => ReactNode;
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

    const jobByPath = new Map(clones.map(job => [job.path, job]));
    const views = folderViews({ folders }, info);
    const rows = mergeSpaceFolderRows(views, setup?.rows ?? []).map(({ view, setup: row }) => {
        const currentPath = view && !view.missing ? view.folder.path : undefined;
        const path = currentPath ?? ((row && folderSetupPath(row)) || view?.folder.path || '');
        return { path, view, row, currentPath, job: jobByPath.get(path) };
    });
    for (const job of clones) {
        if (!rows.some(row => row.path === job.path))
            rows.push({ path: job.path, job, view: undefined, row: undefined, currentPath: undefined });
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

    const isBusy = Boolean(pending || setup?.busy || clones.length);
    const reportBusy = useRef(onBusyChange);
    reportBusy.current = onBusyChange;
    useEffect(() => reportBusy.current?.(isBusy), [isBusy]);

    const complete =
        !pending &&
        !clones.length &&
        Boolean(project && setup?.status === 'ready' && !setup.busy) &&
        Boolean(setup?.rows.length && setup.rows.every(row => row.linked));
    useEffect(() => {
        if (complete) onComplete?.();
    }, [complete, onComplete]);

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
    const found = entries.flatMap(({ row, view, currentPath }) =>
        row?.path && !row.linked && !row.destination && !currentPath
            ? [{ id: row.folder.id, previousPath: view?.folder.path }]
            : []
    );
    const connectsAll = found.length > 1;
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
                getPathNote={({ row, currentPath, job }) =>
                    row && setup && !currentPath && !job ? folderPathNote(row, setup, deviceName) : undefined
                }
                getName={entry => entry.name}
                renderDetails={({ view, row, currentPath, job }) => (
                    <>
                        {view && project && <FolderState project={project} view={view} />}
                        {row && setup && (
                            <FolderSetupDetails
                                row={row}
                                setup={setup}
                                currentPath={currentPath}
                                preparationError={
                                    row === preparationRow && !setup.error ? preparation?.message : undefined
                                }
                            />
                        )}
                        {row && setup && !currentPath && <FolderCandidates row={row} setup={setup} />}
                        {job && <CloneProgress job={job} />}
                    </>
                )}
                renderActions={({ view, name, row, currentPath }) => (
                    <>
                        {row && setup ? (
                            <FolderSetupActions
                                row={row}
                                setup={setup}
                                previousPath={view?.folder.path}
                                currentPath={currentPath}
                                disabled={pending || (view?.isMain && (info?.activeRuns ?? 0) > 0)}
                            />
                        ) : (
                            view &&
                            edit && (
                                <LocateButton
                                    view={view}
                                    transport={transport}
                                    onLocate={() => void change(() => locateFolderByDialog(root, edit, view.folder))}
                                    isDisabled={view.isMain && (info?.activeRuns ?? 0) > 0}
                                />
                            )
                        )}
                        {view?.remote && <RemoteButton remote={view.remote} />}
                        {view && edit && !edit.personal && (
                            <RenameFolderButton root={root} project={edit} view={view} name={name} />
                        )}
                    </>
                )}
                canRemove={({ job, view }) => Boolean(job || (view && folders.length > 1))}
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
                    <Button
                        size="sm"
                        variant="bordered"
                        isDisabled={setup.busy}
                        onPress={() => void (setup.status === 'failed' ? setup.load() : setup.find())}
                    >
                        {m.common_retry()}
                    </Button>
                </FolderNotice>
            ) : setup?.unpaired ? (
                <FolderNotice text={m.desktop_space_folders_unpaired()}>
                    <Button
                        size="sm"
                        variant="bordered"
                        isPending={setup.discovering}
                        onPress={() => void setup.find()}
                    >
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
            {(connectsAll || action) && (
                <Box direction="row" justify="end" gap="sm" wrap>
                    {connectsAll && (
                        <Button
                            color="contrast"
                            isPending={setup?.attaching}
                            isDisabled={pending || setup?.busy || !setup?.canAttach}
                            onPress={() => void setup?.connectAll(found)}
                        >
                            {m.desktop_space_folders_connect_all()}
                        </Button>
                    )}
                    {action?.(isBusy)}
                </Box>
            )}
        </PlaceTransportProvider>
    );
});

/** The user belongs to the organization of the Space without administering it. An unknown role counts as an administrator: the server has the last word. */
function isMemberOnly(root: RootStore, { backendId, spaceId }: SpaceFolderSetup): boolean {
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
                variant="filling"
                color="secondary"
                size="sm"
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
