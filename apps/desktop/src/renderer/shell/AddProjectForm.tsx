import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { ListBoxItem } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';

import { LOCAL_DAEMON_ID } from '../../shared/daemons';
import { addFolders } from '../features/settings/projects/projectActions';
import styles from './AddProjectForm.module.css';
import { CloneProgress } from './CloneProgress';
import { FolderList } from './FolderList';
import { useDraftFolders } from './useDraftFolders';

import type { Project } from '@clowdy/protocol';
import type { Transport } from '../daemon/transport';
import type { RootStore } from '../stores';

/**
 * "Add project": a name and the folders, the first of which is the main one, where the agents work. The name follows the main folder
 * until the person types one; with no folders the daemon makes a new folder named after the project, so only then is a name needed.
 * The same folders as a project that exists switch to that project, and a toast says why nothing was added.
 *
 * A folder that is being cloned is in the list at once, with how far the clone has got. Adding the space does not wait for it: the folders that are there make the space now, and a clone joins
 * it when it is made. A space with nothing but clones is made when the first of them ends, so the daemon does not make it a folder of its own meanwhile. A clone that ends after the form was
 * closed does the same, so closing the form never loses it.
 */
export function AddProjectForm({ root, initialDaemonId }: { root: RootStore; initialDaemonId?: string }) {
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
    const [error, setError] = useState('');
    const [isPending, setIsPending] = useState(false);
    const machines = root.availableCreateMachines?.() ?? [];
    const initialMachine =
        initialDaemonId && machines.some(machine => machine.daemonId === initialDaemonId)
            ? initialDaemonId
            : LOCAL_DAEMON_ID;
    const [selectedDaemonId, setSelectedDaemonId] = useState<string>(initialMachine);
    const [targetTransport, setTargetTransport] = useState<Transport>(root.transport);
    const [loadingMachine, setLoadingMachine] = useState(initialMachine !== LOCAL_DAEMON_ID);
    const selectedDaemonRef = useRef(initialMachine);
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
                { ...(latestName.current && { name: latestName.current }), folders: [folder] },
                { select: false, daemonId: selectedDaemonRef.current }
            );

            if (!result.ok) {
                toast.error({ title: "Couldn't add the space", message: result.error.message });

                return;
            }

            space.current.project = result.data.project;

            toast.info({
                message: result.data.existing
                    ? `${result.data.project.name} has the same folders`
                    : `Added ${result.data.project.name}`,
            });
        });
    // A refusal names the folders as they were sent; once the list changes it no longer describes it.
    const draft = useDraftFolders({ isOpen: () => active.current, onLate: joinLater, onEdit: () => setError('') });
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
        setError('');

        const result = await inOrder(async () => {
            const added = await root.addProject(
                { ...(name && { name }), folders: ready },
                { daemonId: selectedDaemonRef.current }
            );

            if (added.ok) space.current.project = added.data.project;

            return added;
        });

        setIsPending(false);

        if (!result.ok) {
            active.current = true;
            setError(result.error.message);

            return;
        }

        modal.cancel();

        if (result.data.existing)
            toast.info({ message: `Opened ${result.data.project.name}, it has the same folders` });
    };

    const switchMachine = async (nextId: string) => {
        if (nextId === selectedDaemonId) return;
        setSelectedDaemonId(nextId);
        selectedDaemonRef.current = nextId;
        draft.reset();
        setError('');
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
                setError(err instanceof Error ? err.message : 'Remote machine unavailable');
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
                    setError(err instanceof Error ? err.message : 'Remote machine unavailable');
                }
            })
            .finally(() => {
                if (active.current && selectedDaemonRef.current === initialMachine) {
                    setLoadingMachine(false);
                }
            });
    }, []);

    return (
        <form className={styles.form} onSubmit={event => void submit(event)}>
            <Text variant="heading-3">Add space</Text>

            <FormField layout="vertical">
                <FormField.Label>Name</FormField.Label>
                <Input
                    type="text"
                    aria-label="Name"
                    value={typedName ?? mainName}
                    onChange={setTypedName}
                    placeholder={mainName || 'Car Rental'}
                    autoFocus
                />
            </FormField>

            {machines.length > 1 && (
                <FormField layout="vertical">
                    <FormField.Label>Machine</FormField.Label>
                    <Select
                        aria-label="Machine"
                        items={machines}
                        selectedKey={selectedDaemonId}
                        onSelectionChange={(key: unknown) => {
                            if (key !== null) void switchMachine(String(key));
                        }}
                    >
                        {machine => <ListBoxItem id={machine.daemonId} text={machine.name} />}
                    </Select>
                </FormField>
            )}

            <div className={styles.field} role="group" aria-labelledby={foldersId}>
                <Text id={foldersId} variant="heading-5">
                    Folders
                </Text>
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
                    empty="Without folders, Clowdy creates one named after the space"
                />
            </div>

            {error && (
                <Text color="danger" role="alert">
                    {error}
                </Text>
            )}

            {/* No Cancel: the window's close button, Escape and a click outside already close it. */}
            <Button
                type="submit"
                color="contrast"
                fullWidth
                isDisabled={!canSubmit || loadingMachine}
                isPending={isPending || loadingMachine}
            >
                Add space
            </Button>
        </form>
    );
}
