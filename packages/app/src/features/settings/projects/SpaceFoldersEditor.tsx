import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { Shimmer } from '@clowdy/components/Shimmer';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Laptop, Server } from '@clowdy/icons/14';
import { folderNames } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { PlaceTransportProvider } from '../../../daemon/usePlaceTransport';
import { displayError } from '../../../shared/i18nDaemon';
import { openCloneRepository } from '../../../shell/CloneRepositoryForm';
import { FolderList } from '../../../shell/FolderList';
import { projectsInfoOf } from '../../openWith/projectsInfoStore';
import { nativeFolderDialog } from '../../remote/useRemoteMode';
import {
    SpaceFolderAction,
    SpaceFolderMenu,
    SpaceFolderProblem,
    spaceFolderStatus,
} from '../../spaceFolders/SpaceFolderRow';
import { SpaceFolderSetup } from '../../spaceFolders/SpaceFolderSetup';
import {
    folderPicker,
    spaceFolderSetupConnection,
    spaceFolderSetupScope,
    useFolderSetup,
} from '../../spaceFolders/SpaceFolders';
import { type FolderClone, spaceClones } from '../../spaceFolders/spaceClones';
import { openFolderSettings } from './FolderWorkspaceDialog';
import styles from './ProjectDetail.module.css';
import { addFolders, locateFolderByDialog, removeFolder, reorderSpaceFolders } from './projectActions';
import { folderViews } from './projectView';
import { mergeSpaceFolderRows } from './spaceFolderRows';
import { useProjectsInfo } from './useProjectsInfo';

import type { BackendScope, Project, ProjectFolder, ProjectId, ProjectInfo } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { Transport } from '../../../daemon/transport';
import type { CloneJob } from '../../../shell/cloneJob';
import type { RootStore } from '../../../stores';

const EMPTY_KEYS = () => '';

/** In place of the folders when they could not be had. */
function FolderCardError({ text, action }: { text: string; action?: ReactNode }) {
    return (
        <>
            <Text role="alert" variant="sm" color="danger" align="center" wrap="anywhere">
                {text}
            </Text>
            {action}
        </>
    );
}

/** In place of the folders while they are on their way. */
function FolderCardLoading({ text }: { text: string }) {
    return (
        <Box direction="row" align="center" gap="sm">
            <Spinner size="xxs" aria-hidden="true" />
            <Text role="status" variant="sm" color="secondary" wrap="anywhere">
                <Shimmer>{text}</Shimmer>
            </Text>
        </Box>
    );
}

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
                <FolderList
                    items={[]}
                    getKey={EMPTY_KEYS}
                    getPath={EMPTY_KEYS}
                    getName={EMPTY_KEYS}
                    empty={
                        opening ? (
                            <FolderCardLoading text={m.desktop_preparing_space_on_name({ name: targetName })} />
                        ) : (
                            <FolderCardError
                                text={connectionError || m.desktop_settings_space_remote_unavailable()}
                                action={
                                    connection &&
                                    machine && (
                                        <Button
                                            size="sm"
                                            variant="bordered"
                                            onPress={() => setRetry(value => value + 1)}
                                        >
                                            {m.common_retry()}
                                        </Button>
                                    )
                                }
                            />
                        )
                    }
                />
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
                ? {
                      transport,
                      projectId: project.id,
                      folderId: view.folder.id,
                      name: row.folder.name,
                      url,
                      path,
                      root,
                      ...(setup && { deviceName: root.daemonLabel(setup.daemonId) }),
                  }
                : undefined;
        return { path, view, row, clone, job: jobByPath.get(path) };
    });
    for (const job of clones) {
        if (!rows.some(row => row.path === job.path))
            rows.push({ path: job.path, job, view: undefined, row: undefined, clone: undefined });
    }
    const namedPreparationRows = preparation?.folderName
        ? setup?.rows.filter(row => row.folder.name === preparation.folderName)
        : undefined;
    const preparationRow =
        preparation &&
        (setup?.rows.find(row => row.folder.id === preparation.folderId) ??
            (namedPreparationRows?.length === 1 ? namedPreparationRows[0] : undefined));
    const names = folderNames(rows.map(entry => entry.view?.folder ?? { path: entry.path }));
    const entries = rows.map((item, index) => {
        const entry = {
            ...item,
            setup,
            name: item.view?.name ?? item.row?.folder.name ?? names[index] ?? item.path,
            preparationError: item.row && item.row === preparationRow ? preparation?.message : undefined,
        };
        return { ...entry, status: spaceFolderStatus(entry) };
    });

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

    /** The Space learns the address before its folders are read again. A folder that was moved or removed meanwhile stays as the user left it. */
    const restore = async (projectId: ProjectId, { id, path }: ProjectFolder) => {
        const current = root.projectById(projectId);
        if (current?.folders.some(folder => folder.id === id && folder.path === path))
            await root.syncProjectFolders(current);
        await setup?.load();
        await projectsInfoOf(transport).refreshProject(projectId, { coalesce: false });
    };

    /** `folder` is the one of the Space the repository goes back into. */
    const startClone = (job: CloneJob, folder?: ProjectFolder) => {
        waiting.current.add(job);
        setClones(current => [...current, job]);
        void job.result.then(async path => {
            if (!waiting.current.delete(job)) return;
            if (path !== undefined)
                await change(() => (folder && project ? restore(project.id, folder) : join([path])));
            if (active.current) setClones(current => current.filter(candidate => candidate !== job));
        });
    };

    const cancelJob = (job: CloneJob): boolean => {
        if (!waiting.current.delete(job)) return false;
        job.cancel();
        setClones(current => current.filter(candidate => candidate !== job));
        return true;
    };

    const edit = canEditProject && project;
    // On another device folders join a Space through the rows it already has.
    // The first folder of a Space goes into its shared list, which only an administrator of the organization changes.
    const memberOnly = Boolean(setup && !project && isMemberOnly(root, setup));
    const canAdd =
        Boolean(edit) || (!project && canEditProject && setup?.status === 'ready' && !setup.unpaired && !memberOnly);
    const pickerOf = ({ view, row }: (typeof entries)[number]) => {
        if (row && setup)
            return folderPicker(setup, path => {
                const previousPath = view?.folder.path;
                const create = !view || Boolean(view.setup) || view.missing;
                if (setup.isCurrent() && path !== previousPath)
                    void setup.choosePath(row.folder.id, path, { previousPath, create });
            });
        // The dialog picks a folder of this computer, not of the server the project's folders are on.
        if (!view || !edit || setup?.status === 'loading' || !nativeFolderDialog(transport)) return undefined;
        return () => void change(() => locateFolderByDialog(root, edit, view.folder));
    };
    // One that something else on the device clones is not for this window to start or to wait for.
    const isRunning = ({ projectId, folderId }: FolderClone) => spaceClones.isRunning(projectId, folderId);
    const toClone = entries.flatMap(({ clone, view, row }) =>
        clone && (isRunning(clone) || !(view?.setup?.hasFiles || view?.setup?.cloning || row?.candidates.length))
            ? [clone]
            : []
    );
    const isCloning = toClone.every(isRunning);
    const isGitMissing = root.githubFor(transport).setup?.git?.installed === false;
    const emptyError =
        entries.length === 0 && setup?.error ? (
            <FolderCardError
                text={setup.error}
                action={
                    <Button size="sm" variant="bordered" isDisabled={setup.busy} onPress={() => void setup.load()}>
                        {m.common_retry()}
                    </Button>
                }
            />
        ) : undefined;
    return (
        <PlaceTransportProvider value={transport}>
            <FolderList
                isBusy={pending || setup?.busy}
                items={entries}
                getKey={entry => entry.row?.folder.id ?? entry.view?.folder.id ?? entry.path}
                getSpaceFolderId={entry => entry.row?.folder.id}
                getPath={entry => entry.path}
                getName={entry => entry.name}
                renderStatus={entry => entry.status}
                renderDetails={entry => <SpaceFolderProblem entry={entry} />}
                renderActions={(entry, remove) => {
                    const { view } = entry;
                    const onPick = pickerOf(entry);
                    const agentsWork = Boolean(view?.isMain && (info?.activeRuns ?? 0) > 0);
                    const isBusy = pending || Boolean(setup?.busy);
                    // A folder that is not in the account's list is moved on this computer alone, which needs no connection to the account.
                    const isBlocked =
                        isBusy ||
                        Boolean(entry.row && setup?.unpaired) ||
                        Boolean(view?.setup?.cloning || (entry.clone && isRunning(entry.clone)));
                    const { job } = entry;
                    const onCloneFromGit =
                        edit && view?.missing && setup?.status !== 'loading'
                            ? () =>
                                  openCloneRepository({
                                      transport,
                                      root,
                                      ...(setup && { deviceName: root.daemonLabel(setup.daemonId) }),
                                      destination: view.folder.path,
                                      onClone: started => startClone(started, view.folder),
                                  })
                            : undefined;
                    return (
                        <>
                            <SpaceFolderAction
                                entry={entry}
                                onPick={onPick}
                                onCloneFromGit={onCloneFromGit}
                                isDisabled={isBlocked || agentsWork}
                                // The list moves the focus on after it takes a row away, but does nothing while it is busy.
                                onCancel={job && (remove && !isBusy ? remove : () => void cancelJob(job))}
                            />
                            {!job && (
                                <SpaceFolderMenu
                                    entry={entry}
                                    onPick={onPick}
                                    onCloneFromGit={onCloneFromGit}
                                    pickBlocked={agentsWork ? m.desktop_space_folders_agents_working() : undefined}
                                    isDisabled={isBlocked}
                                    onRename={
                                        view && edit && !edit.personal
                                            ? () =>
                                                  openFolderSettings({
                                                      root,
                                                      projectId: edit.id,
                                                      folderId: view.folder.id,
                                                      name: entry.name,
                                                      section: 'name',
                                                  })
                                            : undefined
                                    }
                                    onRemove={remove}
                                    isRemoveDisabled={isBusy}
                                />
                            )}
                        </>
                    );
                }}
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
                              if (job) return cancelJob(job) && !view;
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
                onClone={job => startClone(job)}
                transport={transport}
                empty={
                    emptyError ??
                    (setup?.status === 'loading' ? (
                        <FolderCardLoading text={m.desktop_space_folders_loading()} />
                    ) : setup?.status === 'ready' ? (
                        memberOnly ? (
                            m.desktop_space_folders_empty_member()
                        ) : (
                            m.desktop_space_folders_empty()
                        )
                    ) : undefined)
                }
            />
            {setup?.error && !emptyError ? (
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
            {toClone.length > 1 && (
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

/** Whether the user belongs to the organization of the Space without administering it. An unknown role counts as an administrator: the server has the last word. */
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
