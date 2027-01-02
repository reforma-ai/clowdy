import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { EyeOff } from '@clowdy/icons/14';
import { folderNames, repositoryIdentityOf } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { TransportError } from '../../../daemon/transport';
import { PlaceTransportProvider } from '../../../daemon/usePlaceTransport';
import { homeFolder } from '../../../shared/homeFolder';
import { displayError } from '../../../shared/i18nDaemon';
import { openCloneRepository } from '../../../shell/CloneRepositoryForm';
import { FolderList } from '../../../shell/FolderList';
import { FolderListError, FolderListLoading } from '../../../shell/FolderListState';
import { folderChooser } from '../../../shell/folderChooser';
import { daemonProjects } from '../../../stores/daemonScope';
import { DevicePicker } from '../../backends/DevicePicker';
import { deviceChoices, useDevice } from '../../backends/useDevice';
import { projectsInfoOf } from '../../openWith/projectsInfoStore';
import { openEditFolder } from '../../spaceFolders/EditFolderDialog';
import {
    SpaceFolderAction,
    SpaceFolderMenu,
    SpaceFolderProblem,
    spaceFolderStatus,
} from '../../spaceFolders/SpaceFolderRow';
import { SpaceFolderSetup } from '../../spaceFolders/SpaceFolderSetup';
import { spaceFolderConnection, spaceFolderSetupScope, useFolderSetup } from '../../spaceFolders/SpaceFolders';
import { type FolderClone, spaceClones } from '../../spaceFolders/spaceClones';
import { openFolderSettings } from './FolderWorkspaceDialog';
import { addFolders, locateFolder, removeFolder, reorderSpaceFolders, setFolderSettings } from './projectActions';
import { folderViews } from './projectView';
import { mergeSpaceFolderRows } from './spaceFolderRows';
import { useProjectsInfo } from './useProjectsInfo';

import type { BackendScope, GitCloneSpace, Project, ProjectFolder, ProjectId, ProjectInfo } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { Transport } from '../../../daemon/transport';
import type { CloneJob } from '../../../shell/cloneJob';
import type { RootStore } from '../../../stores';

const EMPTY_KEYS = () => '';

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
    // A Space whose account cannot be reached now, or that is in none, has its folders on the device that has its project.
    const [picked, setDaemonId] = useState(
        () =>
            initialDaemonId ??
            (scope
                ? root.cloudOnly
                    ? undefined
                    : root.daemons.primaryId
                : root.resolveDaemonId({ projectId: initial.id }))
    );
    const selectedSpace = root.selectedProjectId && root.spaceForUiProject(root.selectedProjectId);
    const inScope =
        !followsSelection ||
        (selectedSpace && selectedSpace.backendId === scope?.backendId && selectedSpace.spaceId === scope.spaceId);
    const connection = scope && inScope ? spaceFolderConnection(root, scope, scope.account) : undefined;
    const { devices, chosenId } = scope
        ? deviceChoices(root, picked, scope.backendId)
        : { devices: [], chosenId: picked };
    // The web version has no computer of its own, so it starts with the device that has the Space. Opening the window makes folders on the device, so with several and none that has it the user chooses.
    const isLookingForDevice = !chosenId && root.isSpaceDevicesLoading(initial.id);
    const daemonId =
        chosenId ??
        (isLookingForDevice
            ? undefined
            : (deviceWithSpace(root, initial.id, devices) ?? (devices.length === 1 ? devices[0] : undefined))
                  ?.daemonId);
    // The choice then stays: a device that goes offline must not hand the window over to another one.
    if (!picked && daemonId) setDaemonId(daemonId);
    const device = useDevice(root, daemonId);
    const { transport } = device;
    const project =
        transport && daemonId
            ? ((scope && root.spaceFolderDeviceProject(scope, daemonId)) ??
              daemonProjects(root, transport).find(({ id }) => id === initial.id))
            : undefined;

    // What the page knows already is of this computer's project.
    const known = project && project.id === initial.id && transport === root.transport ? info : undefined;
    const { info: loaded } = useProjectsInfo({
        enabled: Boolean(project && !known),
        only: transport && project && { transport, projectId: project.id },
        reloadKey: JSON.stringify(project?.folders),
    });
    const targetInfo = known ?? (project && loaded.get(project.id));

    return frame(
        !isLookingForDevice && (
            <DevicePicker devices={devices} chosenId={daemonId} onChoose={setDaemonId} variant="filling" />
        ),
        transport && daemonId && (project || connection) ? (
            <FolderEditorSession
                key={JSON.stringify([scope?.account, scope?.spaceId, daemonId, Boolean(connection)])}
                root={root}
                spaceProjectId={initial.id}
                cloneSpace={{ spaceId: initial.id, ...root.spaceForUiProject(initial.id), spaceName: initial.name }}
                isPersonal={Boolean(initial.personal)}
                daemonId={daemonId}
                project={project}
                info={targetInfo}
                transport={transport}
                preparation={daemonId === initialDaemonId ? preparation : undefined}
                isOpen={isOpen}
                create={() =>
                    scope && connection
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
        ) : (
            <FolderList
                items={[]}
                getKey={EMPTY_KEYS}
                getPath={EMPTY_KEYS}
                getName={EMPTY_KEYS}
                empty={
                    device.status === 'connecting' ? (
                        <FolderListLoading
                            text={m.desktop_preparing_space_on_name({ name: root.daemonLabel(daemonId ?? '') })}
                        />
                    ) : isLookingForDevice ? (
                        <FolderListLoading text={m.desktop_connecting_to_devices()} />
                    ) : device.status === 'none' && devices.length > 0 ? (
                        m.desktop_choose_device_for_this_space()
                    ) : (
                        <FolderListError
                            text={device.error ?? m.desktop_workspace_no_machine_is_available_for_this_space_yet()}
                            onRetry={device.status === 'failed' ? device.retry : undefined}
                        />
                    )
                }
            />
        )
    );
});

const FolderEditorSession = observer(function FolderEditorSession({
    root,
    spaceProjectId,
    cloneSpace,
    isPersonal,
    daemonId,
    project,
    info,
    transport,
    preparation,
    isOpen,
    create,
}: {
    root: RootStore;
    spaceProjectId: ProjectId;
    cloneSpace: GitCloneSpace;
    isPersonal: boolean;
    daemonId: string;
    project?: Project;
    info?: ProjectInfo;
    transport: Transport;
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
                      deviceName: root.daemonLabel(daemonId),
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

    // Only an administrator of the organization changes the shared list of a Space.
    const memberOnly = Boolean(setup && isMemberOnly(root, setup));
    const publishes = setup?.status === 'ready' && !setup.unpaired && !memberOnly;
    // The folder goes into the Space's list and to the device in one step. A Space whose list cannot be changed now or by this user gets it on the device alone.
    const join = async (paths: string[]) => {
        const known = new Set(project?.folders.map(({ path }) => path));
        if (publishes) for (const path of paths) if (!known.has(path)) await setup.add(path);
        // Also for a folder it has already: a clone may have given it a repository the Space does not know.
        if (project && (!publishes || paths.some(path => known.has(path)))) {
            await addFolders(root, transport, project, publishes ? paths.filter(path => known.has(path)) : paths);
            await setup?.load();
        }
    };

    const add = (paths: string[]) => {
        if (paths.length && active.current && (isOpen?.() ?? true)) void change(() => join(paths));
    };

    /** The Space learns the address before its folders are read again. A folder that was moved or removed meanwhile stays as the user left it. */
    const restore = async (projectId: ProjectId, { id, path }: ProjectFolder) => {
        if (
            root
                .projectsFor(transport)
                .find(({ id }) => id === projectId)
                ?.folders.some(folder => folder.id === id && folder.path === path)
        )
            await root.syncProjectFolders(transport, projectId);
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

    const canAdd = Boolean(project) || publishes;
    const browseFolders = folderChooser(transport, root.daemonLabel(daemonId));
    const moveFolder = (
        { view, row }: (typeof entries)[number],
        path: string,
        previousPath = view?.folder.path ?? row?.path
    ) =>
        change(async () => {
            if (path === previousPath) return true;
            if (row && setup) {
                const current = setup.rows.find(item => item.folder.id === row.folder.id);
                if (!current || (current.path && current.path !== previousPath))
                    throw new Error(m.desktop_settings_space_folders_reopen());
                return setup.choosePath(row.folder.id, path, {
                    previousPath,
                    create: !view || Boolean(view.setup) || view.missing,
                });
            }
            return view && project
                ? locateFolder(
                      root,
                      transport,
                      project,
                      { ...view.folder, path: previousPath ?? view.folder.path },
                      path
                  )
                : false;
        });
    // One that something else on the device clones is not for this window to start or to wait for.
    const isRunning = ({ projectId, folderId }: FolderClone) => spaceClones.isRunning(projectId, folderId);
    const emptyError =
        entries.length === 0 && setup?.error ? (
            <FolderListError text={setup.error} isDisabled={setup.busy} onRetry={() => void setup.load()} />
        ) : undefined;
    const rowKeyOf = (entry: (typeof entries)[number]) => entry.row?.folder.id ?? entry.view?.folder.id ?? entry.path;
    const folderKeysOf = (entry: (typeof entries)[number]) =>
        [entry.view?.folder.id, entry.row?.folder.id].filter((id): id is string => Boolean(id));
    const hiddenRowKeys = new Set(
        entries
            .filter(entry => {
                if (isPersonal) return false;
                const keys = folderKeysOf(entry);
                return keys.length > 0 && root.isFolderHidden(spaceProjectId, daemonId, keys);
            })
            .map(rowKeyOf)
    );
    return (
        <PlaceTransportProvider value={transport}>
            <FolderList
                isBusy={pending || setup?.busy}
                items={entries}
                getKey={rowKeyOf}
                getSpaceFolderId={entry => entry.row?.folder.id}
                getPath={entry => entry.path}
                getName={entry => entry.name}
                renderIcon={entry => (hiddenRowKeys.has(rowKeyOf(entry)) ? <EyeOff /> : undefined)}
                isHidden={entry => hiddenRowKeys.has(rowKeyOf(entry))}
                renderStatus={entry => entry.status}
                renderDetails={entry => <SpaceFolderProblem entry={entry} />}
                renderActions={(entry, remove) => {
                    const { view, row } = entry;
                    const browse =
                        (row && setup) || (view && project && setup?.status !== 'loading') ? browseFolders : undefined;
                    const onPick =
                        browse &&
                        (() =>
                            void browse().then(([path]) => {
                                if (path) void moveFolder(entry, path);
                            }));
                    const agentsWork = Boolean(view?.isMain && (info?.activeRuns ?? 0) > 0);
                    const isBusy = pending || Boolean(setup?.busy);
                    const folderKeys = folderKeysOf(entry);
                    const hidden = hiddenRowKeys.has(rowKeyOf(entry));
                    const canHide = !isPersonal && folderKeys.length > 0;
                    // A folder that is not in the account's list is moved on this computer alone, which needs no connection to the account.
                    const isBlocked =
                        isBusy ||
                        Boolean(entry.row && setup?.unpaired) ||
                        Boolean(view?.setup?.cloning || (entry.clone && isRunning(entry.clone)));
                    const canRename = view && project && !project.personal;
                    const canMove = browse && !isBlocked;
                    const git = row?.folder.git;
                    const canReset =
                        !isBlocked &&
                        row &&
                        view &&
                        git &&
                        setup &&
                        transport.resetSpaceFolder &&
                        transport.capabilities?.spaceFolderReset !== false;
                    const repository =
                        publishes && row && git?.previous !== undefined && !isBlocked
                            ? { setup, folder: row.folder }
                            : undefined;
                    const gitHub =
                        setup && row && publishes && canSetGitHub(root, setup, git?.url)
                            ? { setup, folder: row.folder }
                            : undefined;
                    const edit = () =>
                        openEditFolder({
                            name: view?.folder.settings?.name ?? '',
                            defaultName:
                                (project &&
                                    view &&
                                    folderNames(
                                        project.folders.map(folder =>
                                            folder.id === view.folder.id
                                                ? { ...folder, settings: { ...folder.settings, name: undefined } }
                                                : folder
                                        )
                                    )[project.folders.findIndex(folder => folder.id === view.folder.id)]) ??
                                entry.name,
                            rename: canRename
                                ? name => setFolderSettings(root, transport, project, view.folder, { name })
                                : undefined,
                            path: view?.folder.path ?? row?.path,
                            home: homeFolder.forTransport(transport),
                            browse: canMove ? browse : undefined,
                            move:
                                canMove && !agentsWork
                                    ? async (path, previousPath) => {
                                          const moved = await moveFolder(entry, path, previousPath);
                                          const current =
                                              row && setup?.rows.find(item => item.folder.id === row.folder.id);
                                          if (!moved)
                                              throw new TransportError(
                                                  current?.failure?.message ?? m.desktop_space_folder_path_not_saved(),
                                                  409,
                                                  undefined,
                                                  current?.failure?.details
                                              );
                                          return current?.path ?? path;
                                      }
                                    : undefined,
                            pathBlocked: agentsWork ? m.desktop_space_folders_agents_working() : undefined,
                            reset: canReset ? previousPath => setup.resetPath(row.folder.id, previousPath) : undefined,
                            repositoryUrl: git?.url ?? view?.remote?.href ?? view?.remote?.text,
                            repository,
                            gitHub,
                        });
                    const { job } = entry;
                    const onCloneFromGit =
                        project && view?.missing && setup?.status !== 'loading'
                            ? () =>
                                  openCloneRepository({
                                      transport,
                                      root,
                                      deviceName: root.daemonLabel(daemonId),
                                      destination: view.folder.path,
                                      onClone: started => startClone(started, view.folder),
                                  })
                            : undefined;
                    const onWorktreeSettings =
                        view && project && !project.personal
                            ? () =>
                                  openFolderSettings({
                                      root,
                                      transport,
                                      projectId: project.id,
                                      folderId: view.folder.id,
                                      name: entry.name,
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
                                    onEdit={canRename || canMove || canReset || repository ? edit : undefined}
                                    onWorktreeSettings={onWorktreeSettings}
                                    isHidden={hidden}
                                    onToggleHidden={
                                        canHide
                                            ? () => root.setFolderHidden(spaceProjectId, daemonId, folderKeys, !hidden)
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
                    project
                        ? async ({ job, view }) => {
                              if (job) return cancelJob(job) && !view;
                              if (!view) return false;
                              return change(() => removeFolder(root, transport, project, view.folder, !view.missing));
                          }
                        : undefined
                }
                onReorder={
                    project
                        ? next => {
                              const reordered = next.flatMap(entry => entry.view?.folder ?? []);
                              const base = project.folders;
                              setOrder({ base, folders: reordered });
                              void change(() => reorderSpaceFolders(root, transport, project, reordered)).then(() =>
                                  setOrder(undefined)
                              );
                          }
                        : undefined
                }
                canDrop={({ items, target }) => Boolean(target?.view && items.every(item => item.view))}
                onAdd={canAdd ? add : undefined}
                onClone={job => startClone(job)}
                cloneSpace={cloneSpace}
                transport={transport}
                deviceName={root.daemonLabel(daemonId)}
                empty={
                    emptyError ??
                    (setup?.status === 'loading' ? (
                        <FolderListLoading text={m.desktop_space_folders_loading()} />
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
        </PlaceTransportProvider>
    );
});

function deviceWithSpace<T extends { daemonId: string }>(
    root: RootStore,
    projectId: ProjectId,
    machines: readonly T[]
): T | undefined {
    const active = root.resolveDaemonId({ projectId });
    const having = new Set(root.projectBindings(projectId).map(binding => binding.daemonId));
    return (
        machines.find(({ daemonId }) => daemonId === active) ?? machines.find(({ daemonId }) => having.has(daemonId))
    );
}

/** Whether the user belongs to the organization of the Space without administering it. An unknown role counts as an administrator: the server has the last word. */
export function isMemberOnly(root: RootStore, { backendId, spaceId }: BackendScope): boolean {
    const teamId = root.organizationIdOfSpace({ backendId, spaceId });
    const role = root.organizations.find(organization => organization.id === teamId)?.role;
    return role !== undefined && role !== 'admin';
}

/** Whether the user administers the team Organization of the Space, and the repository is one that its GitHub connection can be for. */
function canSetGitHub(root: RootStore, scope: BackendScope, url: string | undefined): boolean {
    const teamId = root.organizationIdOfSpace(scope);
    const organization = root.organizations.find(({ id }) => id === teamId);
    return (
        organization?.role === 'admin' &&
        !organization.personal &&
        Boolean(url && repositoryIdentityOf(url)?.startsWith('github.com/'))
    );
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
