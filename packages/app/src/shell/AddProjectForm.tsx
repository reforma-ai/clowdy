import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { ListBoxItem } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';

import { adminTeamsForConnection, prepareSpaceForMachine } from '../features/backends/backendActions';
import { isConnected } from '../features/backends/backendsView';
import { DevicePicker } from '../features/backends/DevicePicker';
import { keyOf } from '../features/backends/sharedSpaceDirectory';
import { deviceChoices, useDevice } from '../features/backends/useDevice';
import { addFolders } from '../features/settings/projects/projectActions';
import { displayError } from '../shared/i18nDaemon';
import styles from './AddProjectForm.module.css';
import { CloneProgress } from './CloneProgress';
import { FolderList } from './FolderList';
import { FolderListError, FolderListLoading } from './FolderListState';
import { useDraftFolders } from './useDraftFolders';

import type { BackendTeam, Project } from '@clowdy/protocol';
import type { BackendConnection } from '../bridge/backends';
import type { RootStore } from '../stores';

/**
 * "Add project": a name and the folders, the first of which is the main one, where the agents work. The name follows the main folder
 * until the person types one; with no folders the daemon makes a new folder named after the project, so only then is a name needed.
 * The same folders as a project that exists switch to that project, and a toast says why nothing was added.
 *
 * A folder that is being cloned is in the list at once, with how far the clone has got. Adding the space does not wait for it: the folders that are there make the space now, and a clone joins
 * it when it is made. A space with nothing but clones is made when the first of them ends, so the daemon does not make it a folder of its own meanwhile. A clone that ends after the form was
 * closed does the same, so closing the form never loses it.
 *
 * With no device in the account the Space is made in the account alone, and gets its folders once there is one.
 */
export const AddProjectForm = observer(function AddProjectForm({
    root,
    initialDaemonId,
}: {
    root: RootStore;
    initialDaemonId?: string;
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
    const [picked, setPicked] = useState(initialDaemonId);
    const { devices, chosenId } = deviceChoices(root, picked);
    const daemonId = chosenId ?? devices[0]?.daemonId;
    // The default is a choice from then on: a device that goes offline must not hand the form over to another one.
    if (picked === undefined && daemonId) setPicked(daemonId);
    const device = useDevice(root, daemonId);
    const latestDaemonId = useRef(daemonId);
    latestDaemonId.current = daemonId;
    const localOnly = useRef(root.isUsingLocalWorkspace);
    const accountId = devices.find(choice => choice.daemonId === daemonId)?.connectionId;
    const targetConnection = accountId
        ? root.backends?.connectionOf(accountId)
        : root.backends?.available
          ? root.backends.activeRemote
          : undefined;
    const connectedTarget = targetConnection && isConnected(targetConnection) ? targetConnection : undefined;
    const fetchedTeams =
        connectedTarget && loadedTeams?.connectionId === connectedTarget.id ? loadedTeams.teams : undefined;
    // Until the account has answered, what the window already knows of it stands in.
    const directoryTeams =
        connectedTarget &&
        root.backends?.directories.get(connectedTarget.id)?.teams.filter(team => team.role !== 'member');
    const knownTeams = directoryTeams?.length
        ? directoryTeams
        : connectedTarget && connectedTarget.backendId === root.webAuth?.session.backendId
          ? root.organizations.filter(org => org.role === 'admin')
          : [];
    const adminTeams = fetchedTeams ?? knownTeams;
    const targetTeam =
        adminTeams.find(team => team.id === selectedTeamId) ??
        (root.activeOrganizationId ? adminTeams.find(team => team.id === root.activeOrganizationId) : undefined) ??
        adminTeams.find(team => team.name === 'Personal') ??
        adminTeams[0];
    const isMemberOnly = fetchedTeams?.length === 0;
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
    const space = useRef<{ project?: Project; daemonId?: string; tail: Promise<unknown> }>({ tail: Promise.resolve() });
    const latestName = useRef('');
    /** One at a time, in the order they were asked for: a clone that ends while the space is still being made joins it, and does not make a second one. */
    const inOrder = <T,>(task: () => Promise<T>): Promise<T> => {
        const run = space.current.tail.then(task);

        space.current.tail = run.catch(() => undefined);

        return run;
    };
    const joinLater = (folder: string) =>
        void inOrder(async () => {
            const { project, daemonId: owner } = space.current;

            if (project) {
                await addFolders(root, root.daemons.transportOf(owner), project, [folder]);

                return;
            }

            const target = latestDaemonId.current;
            // The window stays where it is: the person is likely in the middle of something else by the time a clone ends.
            const result = await root.addProject(
                {
                    ...(latestName.current && { name: latestName.current }),
                    folders: [folder],
                    ...(targetTeamRef.current && { teamId: targetTeamRef.current }),
                },
                { select: false, daemonId: target, localOnly: localOnly.current }
            );

            if (!result.ok) {
                toast.error({ title: m.desktop_settings_space_add_failed(), message: displayError(result.error) });

                return;
            }

            space.current.project = result.data.project;
            space.current.daemonId = target;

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
    const canSubmit = (folders.length > 0 || name !== '') && !isMemberOnly && device.status !== 'failed';
    const isWaiting = loadingTeams || device.status === 'connecting';
    const waitsForClones = ready.length === 0 && jobs.length > 0;

    useEffect(() => {
        latestName.current = name;
    }, [name]);

    const submit = async (event: FormEvent) => {
        event.preventDefault();

        if (!canSubmit || isPending || isWaiting) return;

        active.current = false;
        localOnly.current = root.isUsingLocalWorkspace;

        // Nothing is there yet to make the space of: the first clone that ends does.
        if (waitsForClones) {
            modal.cancel();

            return;
        }

        setIsPending(true);
        setError(undefined);

        if (device.status === 'none') {
            try {
                await createAccountSpace(root, connectedTarget, name, targetTeam?.id);
                modal.cancel();
            } catch (cause) {
                active.current = true;
                setIsPending(false);
                setError({ error: cause });
            }

            return;
        }

        const result = await inOrder(async () => {
            const added = await root.addProject(
                { ...(name && { name }), folders: ready, ...(targetTeam?.id && { teamId: targetTeam.id }) },
                { daemonId: latestDaemonId.current, localOnly: localOnly.current }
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

    const choose = (next: string) => {
        setPicked(next);
        draft.reset();
        setError(undefined);
    };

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
                    <DevicePicker devices={devices} chosenId={daemonId} onChoose={choose} size="xs" variant="filling" />
                </div>
                <FolderList
                    items={entries}
                    getKey={entry => entry.path}
                    getPath={entry => entry.path}
                    getName={entry => entry.name}
                    renderStatus={entry => entry.job && <CloneProgress job={entry.job} />}
                    // The focus moves on from a removed row by itself, so it stays in the dialog, where Escape closes it.
                    onRemove={draft.remove}
                    onReorder={next => draft.reorder(next.map(entry => entry.path))}
                    onAdd={device.transport && draft.add}
                    onClone={draft.startClone}
                    transport={device.transport}
                    deviceName={daemonId && root.daemonLabel(daemonId)}
                    empty={
                        device.status === 'ready' ? (
                            m.desktop_settings_space_folder_auto()
                        ) : device.status === 'failed' ? (
                            <FolderListError text={device.error} onRetry={device.retry} />
                        ) : device.status === 'connecting' ? (
                            <FolderListLoading
                                text={m.desktop_connections_connecting_to_v0({ v0: root.daemonLabel(daemonId ?? '') })}
                            />
                        ) : (
                            m.desktop_add_space_no_device()
                        )
                    }
                />
            </div>

            {isMemberOnly && <Text color="secondary">{m.desktop_add_space_admins_only()}</Text>}
            {error && (
                <Text color="danger" role="alert">
                    {displayError(error.error)}
                </Text>
            )}

            {/* No Cancel: the window's close button, Escape and a click outside already close it. */}
            <Button
                type="submit"
                color="contrast"
                fullWidth
                isDisabled={!canSubmit || isWaiting}
                isPending={isPending || isWaiting}
            >
                {m.desktop_settings_copy_add_space()}
            </Button>
        </form>
    );
});

/** A Space in the account that is on no device yet. */
async function createAccountSpace(
    root: RootStore,
    connection: BackendConnection | undefined,
    name: string,
    teamId: string | undefined
): Promise<void> {
    if (!root.backends || !connection) throw new Error(m.desktop_connections_backend_unavailable());
    const { spaceId } = await prepareSpaceForMachine(root.backends, connection.id, name, teamId);
    await root.backends.refresh();
    await root.refreshSharedSpaces(true);
    const added = root.allSharedSpaces.find(choice => choice.space.id === spaceId);
    if (added) root.selectProject(keyOf(added));
}
