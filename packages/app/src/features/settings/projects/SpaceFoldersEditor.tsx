import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { ListBoxItem } from '@clowdy/components/List';
import { ProgressBar } from '@clowdy/components/ProgressBar';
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
    title,
    initialDaemonId,
    preparation,
}: SpaceFoldersEditorProps & { isOpen?: () => boolean; title?: string }) {
    const [scope] = useState(() => spaceFolderSetupScope(root, initial.id));
    const [followsSelection] = useState(() => scope && root.selectedProjectId === initial.id);
    const [backendOnly] = useState(() =>
        scope
            ? !root.projects.some(project => project.id === initial.id)
            : (root.projectState(initial.id)?.backendOnly ?? false)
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

    return (
        <Box gap="lg">
            {(title || scope) && (
                <Box
                    direction="row"
                    align="center"
                    justify={title ? 'between' : 'end'}
                    gap="md"
                    className={title ? styles.folderDialogHeading : undefined}
                >
                    {title && (
                        <Text variant="heading-3" truncate>
                            {title}
                        </Text>
                    )}
                    {deviceOptions.length > 1 ? (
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
                    ) : (
                        <Text variant="sm" color="secondary" className={styles.folderDevice} truncate>
                            {targetName}
                        </Text>
                    )}
                </Box>
            )}
            {scope && ((!local && (!connection || !transport)) || (backendOnly && !connection)) ? (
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
        </Box>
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

    const jobByPath = new Map(clones.map(job => [job.path, job]));
    const views = folderViews({ folders }, info);
    const rows = mergeSpaceFolderRows(views, setup?.rows ?? []).map(({ view, setup: row }) => {
        const currentPath = view && !view.missing ? view.folder.path : undefined;
        const path = currentPath ?? (row?.destination || row?.path) ?? row?.target?.path ?? view?.folder.path ?? '';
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

    const add = (paths: string[]) => {
        if (project && paths.length && active.current && (isOpen?.() ?? true)) {
            void change(async () => {
                await addFolders(root, project, paths);
                await setup?.load();
            });
        }
    };

    const startClone = (job: CloneJob) => {
        waiting.current.add(job);
        setClones(current => [...current, job]);
        void job.result.then(async path => {
            if (!waiting.current.delete(job)) return;
            if (path !== undefined && project) await change(() => addFolders(root, project, [path]));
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
    const canFindFolders =
        setup?.status === 'ready' && entries.some(entry => entry.row && !entry.currentPath && !entry.row.linked);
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
                onAdd={edit ? add : undefined}
                onClone={startClone}
                transport={transport}
                empty={
                    setup?.status === 'loading'
                        ? m.desktop_space_folders_loading()
                        : setup?.status === 'ready'
                          ? m.desktop_space_folders_empty()
                          : undefined
                }
            />
            {setup?.error ? (
                <Box direction="row" align="center" justify="between" gap="sm" wrap>
                    <Text role="alert" variant="sm" color="danger" wrap="anywhere">
                        {setup.error}
                    </Text>
                    <Button
                        size="sm"
                        variant="bordered"
                        isDisabled={setup.busy}
                        onPress={() => void (setup.status === 'failed' ? setup.load() : setup.find())}
                    >
                        {m.common_retry()}
                    </Button>
                </Box>
            ) : (
                <>
                    {setup?.discovering && <ProgressBar aria-label={m.desktop_space_folders_find()} isIndeterminate />}
                    {(canFindFolders || preparation?.retry) && (
                        <Box direction="row" align="center" gap="sm" wrap>
                            {canFindFolders && (
                                <Button
                                    size="sm"
                                    variant="bordered"
                                    isDisabled={setup.busy}
                                    onPress={() => (setup.discovering ? setup.cancelDiscovery() : void setup.find())}
                                >
                                    {setup.discovering ? m.common_cancel() : m.desktop_space_folders_find()}
                                </Button>
                            )}
                            {preparation?.retry && (
                                <Button
                                    size="sm"
                                    variant="bordered"
                                    onPress={preparation.retry}
                                    isDisabled={setup?.busy}
                                >
                                    {m.common_retry()}
                                </Button>
                            )}
                        </Box>
                    )}
                    {preparation && !preparationRow && (
                        <Text role="status" variant="sm">
                            {preparation.message}
                        </Text>
                    )}
                </>
            )}
        </PlaceTransportProvider>
    );
});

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
