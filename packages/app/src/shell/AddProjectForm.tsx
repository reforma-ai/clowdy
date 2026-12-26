import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { ListBoxItem } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Laptop, Server } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';

import { LOCAL_DAEMON_ID } from '../bridge/daemons';
import { backends } from '../features/backends';
import { adminTeamsForConnection } from '../features/backends/backendActions';
import { isConnected } from '../features/backends/backendsView';
import { keyOf } from '../features/backends/sharedSpaceDirectory';
import { useOrganizationDirectory } from '../features/settings/organization/useDirectory';
import { addFolders } from '../features/settings/projects/projectActions';
import { displayError } from '../shared/i18nDaemon';
import styles from './AddProjectForm.module.css';
import { CloneProgress } from './CloneProgress';
import { FolderList } from './FolderList';
import { useDraftFolders } from './useDraftFolders';

import type { BackendSpace, BackendTeam, Project } from '@clowdy/protocol';
import type { Transport } from '../daemon/transport';
import type { RootStore } from '../stores';

const CloudSpaceCreateForm = observer(function CloudSpaceCreateForm({ root }: { root: RootStore }) {
    const { modal } = useModalContext();
    const { data, organization, error: directoryError } = useOrganizationDirectory(root.webAuth);
    const adminOrgs = (data?.organizations ?? []).filter(org => org.role === 'admin');
    const [selectedOrgId, setSelectedOrgId] = useState<string | null>(null);
    const [name, setName] = useState('');
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const alive = useRef(true);

    useEffect(() => {
        alive.current = true;
        return () => {
            alive.current = false;
        };
    }, []);

    const activeOrg = root.activeOrganizationId
        ? adminOrgs.find(org => org.id === root.activeOrganizationId)
        : undefined;
    const targetOrg =
        adminOrgs.find(org => org.id === selectedOrgId) ??
        activeOrg ??
        (organization?.role === 'admin' ? organization : adminOrgs[0]);

    const submit = async (event: FormEvent) => {
        event.preventDefault();
        const webAuth = root.webAuth;
        if (!webAuth || !targetOrg || !name.trim() || pending) return;
        setPending(true);
        setError('');
        try {
            const created = await webAuth.request<BackendSpace>('spaces', {
                teamId: targetOrg.id,
                name: name.trim(),
            });
            await (root.backends ?? backends).refresh();
            await root.refreshSharedSpaces(true);
            if (!alive.current) return;
            const added = root.allSharedSpaces.find(choice => choice.space.id === created.id);
            if (added) root.selectProject(keyOf(added));
            modal.cancel();
        } catch (cause) {
            if (webAuth.statusOfError?.(cause) === 401) webAuth.onAccountChange();
            if (!alive.current) return;
            setError(
                cause instanceof Error ? cause.message : m.web_couldn_t_create_the_space_refresh_to_check_your_access()
            );
        } finally {
            if (alive.current) setPending(false);
        }
    };

    return (
        <form className={styles.form} onSubmit={event => void submit(event)}>
            <Text variant="heading-3">{m.desktop_settings_copy_add_space()}</Text>
            {!data ? (
                directoryError ? (
                    <Text color="danger" role="alert">
                        {directoryError}
                    </Text>
                ) : (
                    <Text color="secondary" role="status">
                        {m.web_loading_your_organizations()}
                    </Text>
                )
            ) : adminOrgs.length === 0 ? (
                <>
                    <Text color="secondary">Only Organization administrators can create Spaces</Text>
                    <Button
                        color="contrast"
                        fullWidth
                        onPress={() => {
                            modal.cancel();
                            root.ui.openSettings('machines');
                        }}
                    >
                        {m.desktop_connections_connect_machine()}
                    </Button>
                </>
            ) : (
                <>
                    {adminOrgs.length > 1 && targetOrg && (
                        <FormField layout="vertical">
                            <FormField.Label>{m.web_organization_label({ name: targetOrg.name })}</FormField.Label>
                            <Select
                                aria-label={m.web_organization_label({ name: targetOrg.name })}
                                selectedKey={targetOrg.id}
                                items={adminOrgs}
                                onSelectionChange={(key: unknown) => {
                                    if (typeof key === 'string') setSelectedOrgId(key);
                                }}
                            >
                                {org => (
                                    <ListBoxItem id={org.id} textValue={org.name}>
                                        {org.name}
                                    </ListBoxItem>
                                )}
                            </Select>
                        </FormField>
                    )}
                    <FormField layout="vertical">
                        <FormField.Label>{m.desktop_settings_copy_name()}</FormField.Label>
                        <Input
                            type="text"
                            aria-label={m.desktop_settings_copy_name()}
                            value={name}
                            onChange={setName}
                            placeholder={m.desktop_settings_space_car_rental_example()}
                            maxLength={200}
                            isDisabled={pending}
                            autoFocus
                        />
                    </FormField>
                    {(error || directoryError) && (
                        <Text color="danger" role="alert">
                            {error || directoryError}
                        </Text>
                    )}
                    <Button type="submit" color="contrast" fullWidth isDisabled={!name.trim()} isPending={pending}>
                        {m.desktop_add_space_action()}
                    </Button>
                </>
            )}
        </form>
    );
});

/**
 * "Add project": a name and the folders, the first of which is the main one, where the agents work. The name follows the main folder
 * until the person types one; with no folders the daemon makes a new folder named after the project, so only then is a name needed.
 * The same folders as a project that exists switch to that project, and a toast says why nothing was added.
 *
 * A folder that is being cloned is in the list at once, with how far the clone has got. Adding the space does not wait for it: the folders that are there make the space now, and a clone joins
 * it when it is made. A space with nothing but clones is made when the first of them ends, so the daemon does not make it a folder of its own meanwhile. A clone that ends after the form was
 * closed does the same, so closing the form never loses it.
 */
export const AddProjectForm = observer(function AddProjectForm({
    root,
    initialDaemonId,
}: {
    root: RootStore;
    initialDaemonId?: string;
}) {
    const machines =
        root.availableCreateMachines?.({ ...(initialDaemonId && { preferredDaemonId: initialDaemonId }) }) ?? [];
    if (root.cloudOnly && machines.length === 0 && root.webAuth) {
        return <CloudSpaceCreateForm root={root} />;
    }
    return <MachineAddProjectForm root={root} initialDaemonId={initialDaemonId} machines={machines} />;
});

const MachineAddProjectForm = observer(function MachineAddProjectForm({
    root,
    initialDaemonId,
    machines,
}: {
    root: RootStore;
    initialDaemonId?: string;
    machines: ReturnType<RootStore['availableCreateMachines']>;
}) {
    const { modal } = useModalContext();
    const foldersId = useId();
    const active = useRef(true);
    useEffect(() => {
        active.current = true;
        return () => {
            active.current = false;
        };
    }, []);
    const [typedName, setTypedName] = useState<string | null>(null);
    const [selectedTeamId, setSelectedTeamId] = useState<string | null>(null);
    const [loadedTeams, setLoadedTeams] = useState<{ connectionId: string; teams: BackendTeam[] }>();
    const [loadingTeams, setLoadingTeams] = useState(false);
    const [error, setError] = useState<{ error: unknown }>();
    const [isPending, setIsPending] = useState(false);
    const initialMachine =
        initialDaemonId && machines.some(machine => machine.daemonId === initialDaemonId)
            ? initialDaemonId
            : (machines[0]?.daemonId ?? LOCAL_DAEMON_ID);
    const [selectedDaemonId, setSelectedDaemonId] = useState<string>(initialMachine);
    const [targetTransport, setTargetTransport] = useState<Transport>(root.transport);
    const [loadingMachine, setLoadingMachine] = useState(initialMachine !== LOCAL_DAEMON_ID);
    const selectedDaemonRef = useRef(initialMachine);
    const selectedMachine = machines.find(machine => machine.daemonId === selectedDaemonId) ?? machines[0];
    const targetConnection =
        selectedMachine?.isLocal === false && selectedMachine.connectionId
            ? root.backends?.connectionOf(selectedMachine.connectionId)
            : root.backends?.available
              ? root.backends.activeRemote
              : undefined;
    const connectedTarget = targetConnection && isConnected(targetConnection) ? targetConnection : undefined;
    const fetchedTeams =
        connectedTarget && loadedTeams?.connectionId === connectedTarget.id ? loadedTeams.teams : undefined;
    const dirTeams = connectedTarget
        ? (fetchedTeams ??
          root.backends?.directories.get(connectedTarget.id)?.teams.filter(team => team.role !== 'member') ??
          [])
        : [];
    const adminTeams =
        dirTeams.length > 0
            ? dirTeams
            : connectedTarget && root.webAuth && connectedTarget.backendId === root.webAuth.session.backendId
              ? root.organizations.filter(org => org.role === 'admin')
              : [];
    const targetTeam =
        adminTeams.find(team => team.id === selectedTeamId) ??
        (root.activeOrganizationId ? adminTeams.find(team => team.id === root.activeOrganizationId) : undefined) ??
        adminTeams.find(team => team.name === 'Personal') ??
        adminTeams[0];
    const targetTeamRef = useRef<string | undefined>(undefined);
    targetTeamRef.current = targetTeam?.id;

    useEffect(() => {
        const backendsStore = root.backends;
        if (!backendsStore || !connectedTarget) {
            setLoadingTeams(false);
            return;
        }
        let cancelled = false;
        setLoadingTeams(true);
        void adminTeamsForConnection(backendsStore, connectedTarget)
            .then(teams => {
                if (!cancelled) setLoadedTeams({ connectionId: connectedTarget.id, teams });
            })
            .catch(() => undefined)
            .finally(() => {
                if (!cancelled) setLoadingTeams(false);
            });
        return () => {
            cancelled = true;
        };
    }, [root.backends, connectedTarget?.id, connectedTarget?.backendId, connectedTarget?.user?.id]);

    // What a clone that ends later does needs the name as it is by then, and the space this form has made: both are kept outside the render.
    const space = useRef<{ project?: Project; tail: Promise<unknown> }>({ tail: Promise.resolve() });
    const latestName = useRef('');
    /** One at a time, in the order they were asked for: a clone that ends while the space is still being made joins it, and does not make a second one. */
    const inOrder = <T,>(task: () => Promise<T>): Promise<T> => {
        const run = space.current.tail.then(task);

        space.current.tail = run.catch(() => undefined);

        return run;
    };
    const joinLater = (folder: string) =>
        void inOrder(async () => {
            const { project } = space.current;

            if (project) {
                await addFolders(root, project, [folder]);

                return;
            }

            // The window stays where it is: the person is likely in the middle of something else by the time a clone ends.
            const result = await root.addProject(
                {
                    ...(latestName.current && { name: latestName.current }),
                    folders: [folder],
                    ...(targetTeamRef.current && { teamId: targetTeamRef.current }),
                },
                { select: false, daemonId: selectedDaemonRef.current }
            );

            if (!result.ok) {
                toast.error({ title: m.desktop_settings_space_add_failed(), message: displayError(result.error) });

                return;
            }

            space.current.project = result.data.project;

            toast.info({
                message: result.data.existing
                    ? m.desktop_settings_space_same_folders({ name: result.data.project.name })
                    : m.desktop_settings_space_added({ name: result.data.project.name }),
            });
        });
    // A refusal names the folders as they were sent; once the list changes it no longer describes it.
    const draft = useDraftFolders({
        isOpen: () => active.current,
        onLate: joinLater,
        onEdit: () => setError(undefined),
    });
    const { entries, folders, jobs, ready } = draft;
    // The name follows the first folder that is there; one that is still being cloned is the main one only when nothing else is.
    const mainName = (entries.find(entry => !entry.job) ?? entries[0])?.name ?? '';
    const name = (typedName ?? mainName).trim();
    const canSubmit = folders.length > 0 || name !== '';
    const waitsForClones = ready.length === 0 && jobs.length > 0;

    useEffect(() => {
        latestName.current = name;
    }, [name]);

    const submit = async (event: FormEvent) => {
        event.preventDefault();

        if (!canSubmit || isPending) return;

        active.current = false;

        // Nothing is there yet to make the space of: the first clone that ends does.
        if (waitsForClones) {
            modal.cancel();

            return;
        }

        setIsPending(true);
        setError(undefined);

        const result = await inOrder(async () => {
            const added = await root.addProject(
                { ...(name && { name }), folders: ready, ...(targetTeam?.id && { teamId: targetTeam.id }) },
                { daemonId: selectedDaemonRef.current }
            );

            if (added.ok) space.current.project = added.data.project;

            return added;
        });

        setIsPending(false);

        if (!result.ok) {
            active.current = true;
            setError({ error: result.error });

            return;
        }

        modal.cancel();

        if (result.data.existing)
            toast.info({ message: m.desktop_settings_space_opened_same_folders({ name: result.data.project.name }) });
    };

    const switchMachine = async (nextId: string) => {
        if (nextId === selectedDaemonId) return;
        setSelectedDaemonId(nextId);
        selectedDaemonRef.current = nextId;
        draft.reset();
        setError(undefined);
        const chosen = machines.find(m => m.daemonId === nextId);
        if (!chosen || chosen.isLocal || !chosen.connectionId || !chosen.machineId) {
            setTargetTransport(root.transport);
            return;
        }
        setLoadingMachine(true);
        try {
            const peer = await root.openEnrolledDaemon({
                connectionId: chosen.connectionId,
                machineId: chosen.machineId,
                backendId: chosen.backendId,
            });
            if (selectedDaemonRef.current === nextId) setTargetTransport(peer.gatedTransport);
        } catch (err) {
            if (selectedDaemonRef.current === nextId) {
                setError({ error: err });
            }
        } finally {
            if (selectedDaemonRef.current === nextId) setLoadingMachine(false);
        }
    };

    useEffect(() => {
        if (initialMachine === LOCAL_DAEMON_ID) return;
        const chosen = machines.find(m => m.daemonId === initialMachine);
        if (!chosen || chosen.isLocal || !chosen.connectionId || !chosen.machineId) return;
        void root
            .openEnrolledDaemon({
                connectionId: chosen.connectionId,
                machineId: chosen.machineId,
                backendId: chosen.backendId,
            })
            .then(peer => {
                if (active.current && selectedDaemonRef.current === initialMachine) {
                    setTargetTransport(peer.gatedTransport);
                }
            })
            .catch(err => {
                if (active.current && selectedDaemonRef.current === initialMachine) {
                    setError({ error: err });
                }
            })
            .finally(() => {
                if (active.current && selectedDaemonRef.current === initialMachine) {
                    setLoadingMachine(false);
                }
            });
    }, []);

    const SelectedMachineIcon = selectedMachine?.isLocal !== false ? Laptop : Server;
    return (
        <form className={styles.form} onSubmit={event => void submit(event)}>
            <Text variant="heading-3">{m.desktop_settings_copy_add_space()}</Text>

            {adminTeams.length > 1 && targetTeam && (
                <FormField layout="vertical">
                    <FormField.Label>{m.desktop_space_organization_label()}</FormField.Label>
                    <Select
                        aria-label={m.desktop_space_organization_label()}
                        selectedKey={targetTeam.id}
                        items={adminTeams}
                        onSelectionChange={(key: unknown) => {
                            if (typeof key === 'string') setSelectedTeamId(key);
                        }}
                    >
                        {team => (
                            <ListBoxItem id={team.id} textValue={team.name}>
                                {team.name}
                            </ListBoxItem>
                        )}
                    </Select>
                </FormField>
            )}

            <FormField layout="vertical">
                <FormField.Label>{m.desktop_settings_copy_name()}</FormField.Label>
                <Input
                    type="text"
                    aria-label={m.desktop_settings_copy_name()}
                    value={typedName ?? mainName}
                    onChange={setTypedName}
                    placeholder={mainName || m.desktop_settings_space_car_rental_example()}
                    autoFocus
                />
            </FormField>

            <div className={styles.field} role="group" aria-labelledby={foldersId}>
                <div className={styles.foldersHeader}>
                    <Text id={foldersId} variant="heading-5">
                        {m.desktop_settings_copy_folders()}
                    </Text>
                    {machines.length > 1 && (
                        <Select
                            aria-label={m.desktop_settings_copy_machine()}
                            size="xs"
                            variant="filling"
                            placement="bottom end"
                            className={styles.deviceSelect}
                            icon={<SelectedMachineIcon aria-hidden="true" />}
                            items={machines}
                            selectedKey={selectedDaemonId}
                            onSelectionChange={(key: unknown) => {
                                if (key !== null) void switchMachine(String(key));
                            }}
                        >
                            {machine => {
                                const ItemIcon = machine.isLocal !== false ? Laptop : Server;
                                return (
                                    <ListBoxItem
                                        id={machine.daemonId}
                                        text={machine.name}
                                        icon={<ItemIcon aria-hidden="true" />}
                                    />
                                );
                            }}
                        </Select>
                    )}
                </div>
                <FolderList
                    items={entries}
                    getKey={entry => entry.path}
                    getPath={entry => entry.path}
                    getName={entry => entry.name}
                    renderDetails={entry => entry.job && <CloneProgress job={entry.job} />}
                    // The focus moves on from a removed row by itself, so it stays in the dialog, where Escape closes it.
                    onRemove={draft.remove}
                    onReorder={next => draft.reorder(next.map(entry => entry.path))}
                    onAdd={draft.add}
                    onClone={draft.startClone}
                    transport={targetTransport}
                    empty={m.desktop_settings_space_folder_auto()}
                />
            </div>

            {error && (
                <Text color="danger" role="alert">
                    {typeof error.error === 'object' && error.error !== null && 'message' in error.error
                        ? displayError(error.error)
                        : m.desktop_settings_space_remote_unavailable()}
                </Text>
            )}

            {/* No Cancel: the window's close button, Escape and a click outside already close it. */}
            <Button
                type="submit"
                color="contrast"
                fullWidth
                isDisabled={!canSubmit || loadingMachine || loadingTeams}
                isPending={isPending || loadingMachine || loadingTeams}
            >
                {m.desktop_settings_copy_add_space()}
            </Button>
        </form>
    );
});
